import { clearReadPermits, forgetPermit, grantMonitorRead, readerSettings } from './services/monitor-read-access.js';
import type { BranchLifecycleService } from './services/branch-lifecycle.js';
import { createBranchLifecycleRouter } from './routes/branch-lifecycle.js';
import { serveMemberWidget } from './services/member-widget.js';
import { widgetReadScope, widgetReadKind } from './services/widget-read-scope.js';
import { MemberVersionDispatch, versionDispatchHeader } from './services/member-version-dispatch.js';
import { lifecycleStopGate } from './services/branch-lifecycle.js';
import { CodeReviewUserKeys } from './services/code-review-user-keys.js';
import { createInstanceCatalogRouter, previewAlternate } from './routes/instance-catalog.js';
import { internalPendingReplayAuth } from './services/internal-pending-replay-auth.js';
import express from 'express';
import { createApiIncidentRecorder } from './services/api-incidents.js';
import { HealingService } from './services/healing.js';
import { createHealingPreview } from './services/healing-preview.js';
import { LocalHealingStore, MongoHealingStore } from './services/healing-store.js';
import { healingSources } from './services/healing-sources.js';
import { healingDayReader, relatedDeployments, type HealingLogStatus } from './services/healing-day.js';
import { configuredInvestigations } from './services/healing-investigations.js';
import { platformTasks } from './services/platform-tasks.js';
import { canInspectHealing, createHealingRouter } from './routes/healing.js';
import { createPerceptionRouter, perceptionGuard } from './routes/perception.js';
import { isHostedSitePreviewRequest, omitHostedSitePreviewBody, redactHostedSitePreviewLog, registryCredentialLogPath } from './services/hosted-site-preview-log-policy.js';
import { describeRestartWait, getRestartWait, resolveRestartStatus } from './services/self-restart-wait.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createBranchRouter, parseGitHubRepoFullName } from './routes/branches.js';
import { SelfMaintenanceRuntime } from './services/self-maintenance-runtime.js';
import { deploymentPhaseBudget } from './services/deployment-phase-budget.js';
import { createDeploymentRunsRouter } from './routes/deployment-runs.js';
import { createDeploymentVersionsRouter } from './routes/deployment-versions.js';
import { createReplicaSetsRouter } from './routes/replica-sets.js';
import { ReplicaSetService } from './services/replica-set.js';
import { isRemoteExecutorOwned } from './services/executor-ownership.js';
import { connectionTokenRequiredScope, shouldRecordConnectionUse } from './services/connection-token-routes.js';
import { computeCdsInstanceId } from './services/orphan-container-reaper.js';
import { setReplicaMemberDeathListener } from './services/infra-lifecycle-watcher.js';
import { createManagedProjectsRouter } from './routes/managed-projects.js';
import { createCdsEventsRouter, subscribeOwnerCdsEvents, type CdsEventOptions } from './routes/cds-events.js';
import { createOperatorConsoleRouter, isOperatorSubmission, isProjectMongoApprovalRoute } from './routes/operator-console.js';
import { createBridgeRouter } from './routes/bridge.js';
import { createProjectsRouter, assertProjectAccess, isBranchGroupsSaveRequest } from './routes/projects.js';
import { SELF_PROJECT_ID } from './services/self-monitoring-bootstrap.js';
import { separateSites } from './services/web-entry.js';
import { createRegistryCredentialsRouter } from './routes/registry-credentials.js';
import { registryStore } from './services/registry-access.js';
import { createPendingImportRouter } from './routes/pending-import.js';
import { createTopologyRouter } from './routes/topology.js';
import { createBootstrapRouter } from './routes/bootstrap.js';
import { isPublicAgentSetupRoute } from './shared/agent-setup.js';
import { isMonitorOnboardingAgentRoute } from './shared/monitor-onboarding.js';
import { SkillProxy } from './services/skill-proxy.js';
import { draftTaskActor, feedbackTaskActor, restrictTaskRoute } from './routes/task-access.js';
import { createAccessRequestsRouter } from './routes/access-requests.js';
import { isAuthenticatedHuman, isHumanSystemOwner, verifiedHumanAccountId } from './services/human-auth.js';
import { humanPrincipalId, isHumanProjectGrantUpdatePending, supportsHumanProjectGrant } from './services/human-project-access.js';
import { createCredentialSelfCheckRouter } from './routes/credential-self-check.js';
import { createIdentityRouter, resolveUserCredential, userCredentialRouteAllowed } from './routes/identity.js';
import {
  authorityMapConnectionPath, CDS_MAP_CONNECTION_PATH, CLUSTER_MAP_CONNECTION_PATH, CLUSTER_MAP_CONNECTION_PROTOCOL,
  ClusterIdentityService, branchResourceSegment, clusterProjectRepository,
} from './services/cluster-identity.js';
import { trustedClusterIdentity, type ClusterIdentityContext, type ClusterMapConnection } from './services/cluster-identity-context.js';
import { canHumanAccessProject as clusterHumanProjectAccess } from './services/human-project-access.js';
import { createIdentityConnectionsRouter } from './routes/identity-connections.js';
import { createProjectInfraResyncRouter } from './routes/project-infra-resync.js';
import { createProjectComposeRouter } from './routes/project-compose.js';
import { createProjectMigrationRouter } from './routes/project-migration.js';
import { createProjectStorageRouter } from './routes/project-storage.js';
import { createProjectDbIsolationRouter } from './routes/project-db-isolation.js';
import { createDbProbeRouter } from './routes/db-probe.js';
import { createMongoIndexRouter } from './routes/mongo-indexes.js';
import { createDbLedgerRouter } from './routes/db-ledger.js';
import { createCacheRouter } from './routes/cache.js';
import { createScheduledJobsRouter } from './routes/scheduled-jobs.js';
import { createReportsRouter, createPublicReportShareRouter, registerReportVideoCheck } from './routes/reports.js';
import { createCodeReviewsRouter } from './routes/code-reviews.js';
import { createImprovementAccess, createImprovementsRouter } from './routes/improvements.js';
import { ImprovementsService, type ImprovementCommit } from './services/improvements.js';
import { createEngineeringPlanningRouter, normalizedPlanningPath } from './routes/engineering-planning.js';
import { designProjectKeyAuthor, designProjectKeyOwnerUserId, resolveEngineeringPlanningAccess, resolveJointBoardProjectIds, resolveJointBoardStorageSlots } from './services/engineering-planning-access.js';
import { createPullRequestMerges } from './services/pull-request-merges.js';
import { createCommitContainment } from './services/commit-containment.js';
import { createDesignGitHubAncestry, createDesignPullRequestPaths, createDesignShippingLookup, readDesignProductionRelease } from './services/design-shipping.js';
import { createAgentActivityMiddleware } from './middleware/agent-activity.js';
import { MemoryAgentActivityStore, type AgentActivityStore } from './services/agent-activity-store.js';
import { environmentAuditFacts } from './services/environment-audit.js';
import { createPlanningPreviewAccessRouter, createPreviewTokenRouter, normalizedPreviewAccessPath, previewAccessPerson } from './routes/planning-preview-access.js';
import { PlanningPreviewAccess, previewPolicyReturnUrl, previewReturnPath, resolvePreviewClientSettings, type PreviewAccessCommit, type PreviewAccessClient } from './services/planning-preview-access.js';
import { planningDecisionHref, planningPreviewDecisionSubject } from './shared/engineering-planning-links.js';
import type { PlanningPullRequestPreview } from './shared/engineering-planning.js';
import { hasActiveGrant } from './services/identity.js';

import { PlanningError, rejectPlanning } from './services/engineering-planning-input.js';
import { createDesignWorkspaceRouter, normalizedDesignPath } from './routes/design-workspace.js';
import { MongoDesignBoardStore } from './services/design-board-store.js';
import { DesignBoardService, type DesignBoardCommit } from './services/design-board.js';
import { toPortableDcHtml } from './shared/design-board.js';
import { DesignWorkspaceService, type DesignWorkspaceCommit } from './services/design-workspace.js';
import { createDesignFrameworkBrowser, createDesignReferenceBrowser } from './services/design-framework-browser.js';
import { createDesignAcceptanceContainer, createDesignBoardSnapshotContainer, createDesignCoverContainer, createDesignHandoffContainer, createDesignReferenceContainer } from './services/design-cover-container.js';
import { computeCdsPrebuiltImageRef } from './services/cds-prebuilt.js';
import { createDesignAcceptanceBrowser } from './services/design-acceptance-browser.js';
import { createDesignCaptureCache } from './services/design-capture-cache.js';
import { createDesignPreviewBuild } from './services/design-preview-build.js';
import { computePublishedBranchWebEntries, publicPreviewHost } from './services/branch-web-entrypoints.js';
import { SpeedService } from './services/speed.js';
import { MemorySpeedStore, type SpeedStore } from './services/speed-store.js';
import { createSpeedRouter } from './routes/speed.js';
import { servingRuntime } from './services/service-runtime.js';
import { designShareHandoffConfig } from './services/design-share-handoff.js';
import { readDesignSourceZip } from './services/design-package.js';
import { MongoDesignWorkspaceStore, projectReviewerLookup } from './services/design-review-notices.js';
import { FileProjectRevisionStore, MongoProjectRevisionStore, type ProjectRevisionStore, type RevisionWindowStore } from './services/project-revision-store.js';
import { EngineeringPlanningService, FileEngineeringPlanningStore, MongoEngineeringPlanningStore } from './services/engineering-planning.js';
import type { EngineeringPlanningStore } from './services/engineering-planning-store.js';
import { startPlanningSweep } from './services/engineering-planning-sweep.js';
import { createPlanningGithubObserver, createPlanningPreviewResolver } from './services/engineering-planning-pull-requests.js';
import { createPlanningFileAnchorProbe } from './services/engineering-planning-file-anchors.js';
import { dtsManagedFreeBytes } from './services/dts-capacity.js';
import { createDtsRouter } from './routes/dts.js';
import { DtsService } from './services/dts.js';
import { dtsCredentialAllowed } from './services/dts-access.js';
import { DtsStore } from './services/dts-store.js';
import { dtsHash, dtsReject } from './services/dts-policy.js';
import type { DtsActor, DtsRun } from './shared/dts.js';
import { CodeReviewService } from './services/code-review.js';
import { codeReviewGithubToken, codeReviewRepositoryRoot } from './services/code-review-source.js';
import { createCodeReviewInputs } from './services/code-review-inputs.js';
import { createCodeReviewMail } from './services/code-review-mail.js';
import { createAcceptanceTasksRouter } from './routes/acceptance-tasks.js';
import { AcceptanceTaskService, startAcceptanceLeaseReaper } from './services/acceptance-tasks.js';
import { createBugReportsRouter, resolveForwardConfig } from './routes/bug-reports.js';
import { createNoticesRouter } from './routes/notices.js';
import { NoticeLedgerService, startNoticeLedger, resolveCurrentNoticeOutbound } from './services/notice-ledger.js';
import { mapNotifierConfigFromEnv } from './services/map-notifier.js';
import { HostCapacitySamplingService } from './services/host-capacity-sampling.js';
import { createHostCapacitySamplingRouter } from './routes/host-capacity-sampling.js';
import { HostCapacityObservationService } from './services/host-capacity-observation.js';
import { createHostCapacityObservationRouter } from './routes/host-capacity-observation.js';
import { backupDirCandidates } from './services/infra-backup-schedule.js';
import { isSealingEnabled } from './infra/secret-seal.js';
import { createPeerSyncRouter, createPeerSyncAdminRouter } from './routes/peer-sync.js';
import { createSnapshotsRouter } from './routes/snapshots.js';
import { createRemoteHostsRouter } from './routes/remote-hosts.js';
import { createReleasesRouter } from './routes/releases.js';
import { createReleaseGovernanceRouter } from './routes/release-governance.js';
import { createReleaseHubRouter } from './routes/release-hub.js';
import { ReleaseOrderService } from './services/release-order-service.js';
import { openLocalReleaseOrderStore, type ReleaseOrderStore } from './services/release-order-store.js';
import { ReleaseLogArchive } from './services/release-log-archive.js';
import { ReleaseCommitClock } from './services/release-commit-clock.js';
import { ReleaseCommitRailReader } from './services/release-commit-rail.js';
import { ReleaseVersionReader } from './services/release-version-reader.js';
import { ReleaseGovernanceService } from './services/release-governance.js';
import { ReleaseGovernanceGit, governanceGitRunner, resolveReleaseProjectRepository } from './services/release-governance-git.js';
import { releaseMergeBackReader } from './services/release-merge-back.js';
import { ReleaseTargetHistoryStore } from './services/release-target-history.js';
import { isDrainBlockedPath, selfUpdateDrainBlockReason } from './services/deploy-drain.js';
import { createCdsSystemConnectionsRouter } from './routes/cds-system-connections.js';
import { CLUSTER_MAP_SCOPES, clusterMapOrigin, sha256Hex, type PairingMember } from './services/connection/pairing-service.js';
import { createCdsSystemTopologyRouter } from './routes/cds-system-topology.js';
import { ControlTraffic, SignalSampler } from './services/ops-signals.js';
import { readMemoryProgress } from './services/memory-progress.js';
import { monitorMemoryReport } from './services/memory-report-probe.js';
import { OpsHistory } from './services/ops-history.js';
import { ExperienceArchive } from './services/experience-archive.js';
import { ReadinessMonitor, RouteProbeTiming, expectedSpaPaths, probeRouteHttp, type RouteCheck } from './services/readiness-monitor.js';
import { OperationSlotsBusyError } from './services/isolated-shell-executor.js';
import { createDashboardEntry } from './services/dashboard-entry.js';
import { createCdsSystemDiagnosticsRouter } from './routes/cds-system-diagnostics.js';
import { sseConnectionTrackerMiddleware, timeMainThreadSection } from './services/main-thread-diagnostics.js';
import { createCdsSystemOffsiteBackupRouter } from './routes/cds-system-offsite-backup.js';
import { createCdsSystemSealedStorageRouter } from './routes/cds-system-sealed-storage.js';
import { defaultEnvFilePath, EnvFileBusyError, readSystemPasswordActivity, rotateBasicPasswordInEnv } from './services/env-file.js';
import { createSystemPasswordApproval } from './services/system-password-approval.js';
import { MIN_PASSWORD_LENGTH } from './services/password.js';
import { createDockerNetworkHealthRouter } from './routes/docker-network-health.js';
import { createTopologyAggregator } from './services/topology-aggregator.js';
import { createInfraBackupRouter } from './routes/infra-backup.js';
import { createBackupRetentionRouter } from './routes/backup-retention.js';
import { createOwnedResourceRetentionRouter } from './routes/owned-resource-retention.js';
import { createInfraDataRouter } from './routes/infra-data.js';
import { createInfraCredentialRotationRouter } from './routes/infra-credential-rotation.js';
import { createLegacyCleanupRouter } from './routes/legacy-cleanup.js';
import { createStorageModeRouter, type StorageModeContext } from './routes/storage-mode.js';
import { createCommentTemplateRouter } from './routes/comment-template.js';
import { createGithubOAuthRouter } from './routes/github-oauth.js';
import { defaultLocalhostDeploy, createGithubWebhookRouter, getWebhookNoiseStats, isCountedCiAck } from './routes/github-webhook.js';
import { buildGateStatus } from './services/build-gate.js';
import { getEventLoopLag } from './services/event-loop-lag.js';
import { getWorkloadCgroupStatus } from './services/workload-cgroup.js';
import { collectControlPlanePressure } from './services/control-plane-pressure.js';
import type { UptimeCycleHealth, UptimeMonitorService } from './services/uptime-monitor.js';
import type { OffHostAuditBreakerState } from './services/offhost-audit-log.js';
import { GitHubAppClient } from './services/github-app-client.js';
import { mapReleaseEvidence } from './services/map-release-evidence.js';
import { verifyProjectReleaseCI } from './services/project-release-ci.js';
import { CheckRunRunner } from './services/check-run-runner.js';
import { resolveGitAuthEnv } from './services/git-auth-env.js';
import { maskBranchExtraProfilesEnv } from './services/secret-masker.js';
import {
  buildLegacyLogoutCookie,
  buildLogoutCookie,
  buildAccountSessionCookies,
  buildSsoLogoutCookie,
  createAuthRouter,
  GH_SESSION_COOKIE,
} from './routes/auth.js';
import { createAuthLocalRouter } from './routes/auth-local.js';
import { createSystemPasswordRouter } from './routes/system-password.js';
import { createAccountIdentitiesRouter } from './routes/account-identities.js';
import { createAccountRecoveryRouters } from './routes/account-recovery.js';
import { createKeyNotificationOwnersRouter } from './routes/key-notification-owners.js';
import { createAccountProposalsRouter } from './routes/account-proposals.js';
import { AccountActionError } from './services/account-actions.js';
import { githubAccountOAuth, googleAccountOAuth, type AccountOAuthDriver } from './services/account-oauth.js';
import { authCookie, createPasskeyRouter, isRecentAuthentication, readAuthCookie, trustedAuthOrigin } from './routes/passkeys.js';
import { createHostedSsoRouter, protectHostedSsoControlBrowser } from './routes/hosted-sso.js';
import { HostedSso } from './services/hosted-sso.js';
import { buildAccountSignoutCookie } from './services/account-signout-proof.js';
import { ACCOUNT_SIGNOUT_PROOF_COOKIE, LEGACY_SESSION_COOKIE, readBrowserCookie, sessionCookieName } from './services/browser-session-cookies.js';
import { isSystemAdministrator, toPublicUser, type CdsUser } from './domain/auth.js';
import {
  TICKET_SSO_COOKIE,
  buildTicketSsoSessionCookie,
  createTicketSsoConfigRouter,
  createTicketSsoPublicRouter,
  ticketSsoSession,
} from './routes/ticket-sso.js';
import { createWorkspacesRouter } from './routes/workspaces.js';
import { MemoryAuthStore } from './infra/auth-store/memory-store.js';
import type { AuthStore } from './infra/auth-store/memory-store.js';
import { GitHubOAuthClient } from './services/github-oauth-client.js';
import { AuthService } from './services/auth-service.js';
import {
  isTicketSsoEnvironmentManaged,
  normalizeTicketSsoConfig,
  publicTicketSsoConfig,
  resolveTicketSsoConfig,
  TicketSsoSessionStore,
  TicketSsoStateStore,
} from './services/ticket-sso.js';
import { WorkspaceService } from './services/workspace-service.js';
import { createGithubAuthMiddleware } from './middleware/github-auth.js';
import { createHumanProjectAccessMiddleware } from './middleware/human-project-access.js';
import { ARTIFACT_VERIFICATION_SOURCE } from './shared/artifact-verification-metrics.js';
import { createProjectActivityRouter } from './routes/project-activity.js';
import { createUserProjectAccessRouter } from './routes/user-project-access.js';
import { resolveActorFromRequest } from './services/actor-resolver.js';
import { MAX_DEPLOYMENT_RUNS_PER_PROJECT, selfUpdateCompletionAt, type StateService } from './services/state.js';
import type { WorktreeService } from './services/worktree.js';
import type { ContainerService } from './services/container.js';
import type { ProxyService } from './services/proxy.js';
import type { BridgeService } from './services/bridge.js';
import type { SchedulerService } from './services/scheduler.js';
import type { JanitorService } from './services/janitor.js';
import type { CdsConfig, IShellExecutor, AgentKeyAccess } from './types.js';
import { isLegacyProjectAgentKey } from './shared/project-agent-key.js';
import type { GracefulShutdownController } from './services/graceful-shutdown.js';
import {
  bodyPreviewFromUnknown,
  classifyHttpRequestKind,
  createBodyCapture,
  createRequestId,
  filterActiveHttpRequests,
  parseHttpLogLayer,
  parseHttpRequestKindValue,
  redactHeaders,
  selectRequestBodyForHttpLog,
  type ActiveHttpRequestRecord,
  type HttpActiveRequestFilter,
  type HttpLogRecord,
  type HttpRequestKind,
  type HttpLogSink,
} from './services/http-log-store.js';
import { beginOperationRequest } from './services/operation-hotspots.js';
import type { ServerEventLogSink, ServerEventCategory, ServerEventSeverity } from './services/server-event-log-store.js';
import type { BranchOperationCoordinator } from './services/branch-operation-coordinator.js';
import { computeBundleFreshness } from './services/bundle-freshness.js';
import { InfraCredentialRotationService } from './services/infra-credential-rotation.js';
import {
  CdsRotationConsumerCoordinator,
  ProjectSharedCredentialRotationBackend,
  StateInfraCredentialRotationStore,
} from './services/infra-credential-rotation-runtime.js';
import { isPreviewInstance } from './services/preview-instance.js';
import { PREVIEW_DEMO_PROJECT_ID } from './services/preview-instance-seed.js';
import { createPreviewWorkspaceDemoRouter, navigationExample } from './routes/preview-workspace-demo.js';
import { loadedPreviewMirrorSummary } from './services/preview-mirror.js';
import { readBundledCdsCliVersion } from './services/cdscli-version.js';
import {
  recommendSelfUpdateTargetBranch,
  resolveRemoteDefaultBranch,
  resolveSelfUpdateTargetBranch,
} from './services/self-update-checkout.js';
import { ScheduledJobService } from './services/scheduled-job-service.js';
import { DeploymentRunService } from './services/deployment-run.js';
import { DeploymentVersionService } from './services/deployment-version.js';
import { ManagedProjectService } from './services/managed-project.js';
import { ReleaseService } from './services/release-service.js';
import { setReleaseDriftNotifier, startReleaseRemoteWatcher } from './services/release-remote-watcher.js';
import { cdsEventsBus } from './services/cds-events-bus.js';
import {
  DeploymentDiagnosisService,
  GatewayDeploymentExplanationProvider,
} from './services/deployment-diagnosis.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getRemoteAddr(req: express.Request): string | undefined {
  return (req.headers['cf-connecting-ip'] as string)
    || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
    || req.ip
    || req.socket?.remoteAddress;
}



/**
 * 单项目作用域的 cdsg_ 全局 Key —— 同时 stamp req.cdsProjectKey（2026-07-09 Codex P1）。
 *
 * 一把 `projects: ['a']`（恰好一个项目）的 cdsg_ key，对项目级操作而言语义等同一把
 * project a 的 cdsp_ key。CDS 有 11+ router、大量端点用「无 cdsProjectKey 即管理员」
 * 的自定义守卫（reports/releases/scheduled-jobs/remote-hosts…），它们不认识 cdsAccess。
 * 与其逐个 router 补 cdsAccess（打地鼠、易漏），不如让单项目 cdsg_ key 直接 stamp
 * cdsProjectKey —— 于是它**透明继承**所有既有 cdsp_ 逐路由防护，一处收口、全局生效。
 *
 * 只对「恰好一个项目」stamp：'all' 是管理员（不 stamp），[] 是 create-only（走系统级
 * 兜底），≥2 的多项目作用域目前在签发端被禁止（见 routes/projects.ts POST /global-agent-keys），
 * 故不会到达这里。cdsAccess 仍并存，供 POST /projects 读 canCreateProjects 放行建项目。
 */
function stampSingleProjectScope(
  req: express.Request,
  match: { keyId: string; access: AgentKeyAccess },
): void {
  const projects = match.access.projects;
  if (Array.isArray(projects) && projects.length === 1) {
    const r = req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } };
    if (!r.cdsProjectKey) {
      r.cdsProjectKey = { projectId: projects[0], keyId: match.keyId };
    }
  }
}

function extractApiMutationContext(req: express.Request, deps: ServerDeps): {
  branchId?: string;
  projectId?: string;
  profileId?: string;
} {
  const branchMatch = req.path.match(/^\/branches\/([^/]+)/);
  const projectMatch = req.path.match(/^\/projects\/([^/]+)/);
  const profileMatch = req.path.match(/\/profiles\/([^/]+)/);
  const branchId = branchMatch ? decodeURIComponent(branchMatch[1]) : undefined;
  const stateBranch = branchId ? deps.stateService.getBranch(branchId) : undefined;
  const projectId =
    stateBranch?.projectId
    || (projectMatch ? decodeURIComponent(projectMatch[1]) : undefined)
    || (typeof req.body?.projectId === 'string' ? req.body.projectId : undefined)
    || (typeof req.query.project === 'string' ? req.query.project : undefined);
  const profileId =
    (profileMatch ? decodeURIComponent(profileMatch[1]) : undefined)
    || (typeof req.body?.profileId === 'string' ? req.body.profileId : undefined)
    || (typeof req.query.profileId === 'string' ? req.query.profileId : undefined);
  return { branchId, projectId, profileId };
}

function shouldAuditApiMutation(req: express.Request): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) return false;
  if (req.path.startsWith('/bridge/heartbeat')) return false;
  if (req.path.startsWith('/bridge/navigate-requests/')) return false;
  if (req.path.startsWith('/bridge/handshake-requests/')) return false;
  if (req.path.startsWith('/bridge/check/')) return false;
  if (req.path === '/bridge/result') return false;
  return true;
}

function normalizeHttpLogPath(pathValue: string): string {
  const rawPath = (pathValue || '').split('?')[0] || '/';
  const segments = rawPath.split('/');
  const staticBranchRoutes = new Set(['stream', 'state-audit', 'lifecycle-cleanup', 'cleanup-damaged-containers', 'cleanup-orphan-containers']);
  const staticExecutorRoutes = new Set(['register', 'capacity', 'dispatch']);
  return segments
    .map((segment, index) => {
      if (!segment) return segment;
      const decoded = decodeURIComponent(segment);
      if (segments[1] === 'api' && segments[2] === 'branches' && index === 3 && !staticBranchRoutes.has(decoded)) return ':branchId';
      if (segments[1] === 'api' && segments[2] === 'projects' && index === 3) return ':projectId';
      if (segments[1] === 'api' && segments[2] === 'executors' && index === 3 && !staticExecutorRoutes.has(decoded)) return ':executorId';
      if (/^[0-9a-f]{7,40}$/i.test(decoded)) return ':sha';
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(decoded)) return ':uuid';
      if (/^op_[A-Za-z0-9_-]+$/.test(decoded)) return ':operationId';
      if (/^[A-Za-z0-9_-]+-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+-[A-Za-z0-9_-]+/.test(decoded)) return ':id';
      return decoded;
    })
    .join('/');
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function isNoiseHttpLog(log: HttpLogRecord): boolean {
  const pathValue = (log.path || '').split('?')[0] || '/';
  const headers = log.request?.headers || {};
  if (headers['x-cds-poll'] === 'true') return true;
  if (pathValue === '/healthz' || pathValue === '/readyz' || pathValue === '/api/health') return true;
  if (pathValue === '/api/self-status/stream' || pathValue === '/api/branches/stream') return true;
  if (pathValue.startsWith('/api/bridge/')) return true;
  if (/^\/api\/projects\/[^/]+\/instances$/.test(pathValue)) return true;
  return false;
}

function summarizeSlowHttpLogs(logs: HttpLogRecord[]): Array<{
  endpoint: string;
  method: string;
  requestKind: HttpRequestKind;
  count: number;
  rps: number;
  windowMs: number;
  errorCount: number;
  errorRate: number;
  cacheHitCount: number;
  cacheHitRate: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  slowest: {
    ts: Date;
    requestId: string;
    status: number;
    durationMs: number;
    path: string;
    branchId?: string | null;
    profileId?: string | null;
  };
}> {
  const groups = new Map<string, {
    endpoint: string;
    method: string;
    requestKind: HttpRequestKind;
    durations: number[];
    errorCount: number;
    cacheHitCount: number;
    firstTs: number;
    lastTs: number;
    slowest: HttpLogRecord;
  }>();
  for (const log of logs) {
    const method = (log.method || 'GET').toUpperCase();
    const requestKind = log.requestKind || classifyHttpRequestKind({
      layer: log.layer,
      method,
      path: log.path,
      headers: log.request?.headers,
    });
    const endpoint = normalizeHttpLogPath(log.path);
    const key = `${requestKind} ${method} ${endpoint}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        endpoint,
        method,
        requestKind,
        durations: [log.durationMs],
        errorCount: log.status >= 400 ? 1 : 0,
        cacheHitCount: log.response?.headers?.['x-cds-cache'] === 'hit' ? 1 : 0,
        firstTs: new Date(log.ts).getTime(),
        lastTs: new Date(log.ts).getTime(),
        slowest: log,
      });
      continue;
    }
    existing.durations.push(log.durationMs);
    if (log.status >= 400) existing.errorCount += 1;
    if (log.response?.headers?.['x-cds-cache'] === 'hit') existing.cacheHitCount += 1;
    const ts = new Date(log.ts).getTime();
    if (Number.isFinite(ts)) {
      existing.firstTs = Math.min(existing.firstTs, ts);
      existing.lastTs = Math.max(existing.lastTs, ts);
    }
    if (log.durationMs > existing.slowest.durationMs) existing.slowest = log;
  }
  return [...groups.values()]
    .map((group) => {
      const sorted = [...group.durations].sort((a, b) => a - b);
      const count = sorted.length;
      const sum = sorted.reduce((acc, value) => acc + value, 0);
      const windowMs = Math.max(1000, group.lastTs - group.firstTs);
      return {
        endpoint: group.endpoint,
        method: group.method,
        requestKind: group.requestKind,
        count,
        rps: Number((count / (windowMs / 1000)).toFixed(3)),
        windowMs,
        errorCount: group.errorCount,
        errorRate: count > 0 ? group.errorCount / count : 0,
        cacheHitCount: group.cacheHitCount,
        cacheHitRate: count > 0 ? group.cacheHitCount / count : 0,
        avgMs: Math.round(sum / Math.max(1, count)),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: sorted[sorted.length - 1] || 0,
        slowest: {
          ts: group.slowest.ts,
          requestId: group.slowest.requestId,
          status: group.slowest.status,
          durationMs: group.slowest.durationMs,
          path: group.slowest.path,
          branchId: group.slowest.branchId,
          profileId: group.slowest.profileId,
        },
      };
    })
    .sort((a, b) => (b.p95Ms - a.p95Ms) || (b.avgMs - a.avgMs) || (b.maxMs - a.maxMs));
}

function summarizeFrequentHttpLogs(logs: HttpLogRecord[]): ReturnType<typeof summarizeSlowHttpLogs> {
  return summarizeSlowHttpLogs(logs)
    .sort((a, b) => (b.count - a.count) || (b.rps - a.rps) || (b.p95Ms - a.p95Ms));
}

function filterHttpLogsByKind(logs: HttpLogRecord[], requestKind: HttpRequestKind): HttpLogRecord[] {
  return logs.filter((log) => (log.requestKind || classifyHttpRequestKind({
    layer: log.layer,
    method: log.method,
    path: log.path,
    headers: log.request?.headers,
  })) === requestKind);
}

function summarizeActiveHttpRequests(active: ActiveHttpRequestRecord[]): {
  total: number;
  over10s: number;
  over30s: number;
  over60s: number;
  byKind: Record<HttpRequestKind, number>;
} {
  const byKind: Record<HttpRequestKind, number> = {
    'user-traffic': 0,
    'control-plane': 0,
    deploy: 0,
    'container-op': 0,
    polling: 0,
    sse: 0,
  };
  for (const request of active) {
    byKind[request.requestKind] += 1;
  }
  return {
    total: active.length,
    over10s: active.filter((request) => request.ageMs >= 10_000).length,
    over30s: active.filter((request) => request.ageMs >= 30_000).length,
    over60s: active.filter((request) => request.ageMs >= 60_000).length,
    byKind,
  };
}

function dedupeActiveHttpRequests(requests: ActiveHttpRequestRecord[]): ActiveHttpRequestRecord[] {
  const byRequestId = new Map<string, ActiveHttpRequestRecord>();
  for (const request of requests) {
    const existing = byRequestId.get(request.requestId);
    if (!existing || request.ageMs > existing.ageMs) {
      byRequestId.set(request.requestId, request);
    }
  }
  return Array.from(byRequestId.values());
}

function activeQueryString(filter: HttpActiveRequestFilter): string {
  const params = new URLSearchParams();
  const entries: Array<[string, string | number | undefined]> = [
    ['limit', filter.limit],
    ['requestId', filter.requestId],
    ['host', filter.host],
    ['layer', filter.layer],
    ['method', filter.method],
    ['pathContains', filter.pathContains],
    ['branchId', filter.branchId],
    ['profileId', filter.profileId],
    ['requestKind', filter.requestKind],
    ['minAgeMs', filter.minAgeMs],
    ['sort', filter.sort],
  ];
  for (const [key, value] of entries) {
    if (value == null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function forwarderDiagnosticsPort(): number {
  const raw = Number.parseInt(process.env.CDS_FORWARDER_PORT || '9090', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 9090;
}

function coerceForwarderActiveRecords(value: unknown): ActiveHttpRequestRecord[] {
  const active = (value as { active?: unknown })?.active;
  if (!Array.isArray(active)) return [];
  return active.flatMap((item) => {
    const row = item as Partial<ActiveHttpRequestRecord>;
    if (!row || typeof row !== 'object') return [];
    if (!row.id || !row.requestId || !row.method || !row.path || !row.layer || !row.requestKind) return [];
    const startedAt = row.startedAt ? new Date(row.startedAt) : new Date();
    const ageMs = Number.isFinite(row.ageMs) ? Math.max(0, Math.floor(row.ageMs || 0)) : Math.max(0, Date.now() - startedAt.getTime());
    return [{
      id: String(row.id),
      startedAt,
      ageMs,
      layer: row.layer,
      requestKind: row.requestKind,
      requestId: String(row.requestId),
      method: String(row.method),
      protocol: row.protocol,
      host: row.host ? String(row.host) : undefined,
      path: String(row.path),
      remoteAddr: row.remoteAddr,
      branchId: row.branchId ?? null,
      profileId: row.profileId ?? null,
      upstream: row.upstream ?? null,
      request: row.request || {},
    }];
  });
}

async function findForwarderActiveRequests(filter: HttpActiveRequestFilter): Promise<ActiveHttpRequestRecord[]> {
  if (process.env.CDS_USE_FORWARDER !== '1' && !process.env.CDS_FORWARDER_PORT) return [];
  try {
    const json = await httpGetJson(
      `http://127.0.0.1:${forwarderDiagnosticsPort()}/__forwarder/active${activeQueryString(filter)}`,
      1000,
    );
    return coerceForwarderActiveRecords(json);
  } catch {
    return [];
  }
}

async function collectActiveHttpRequests(
  store: HttpLogSink | null | undefined,
  filter: HttpActiveRequestFilter,
  options: { excludeRequestId?: string } = {},
): Promise<ActiveHttpRequestRecord[]> {
  // Fetch enough rows from each source before applying the final combined cap,
  // otherwise one busy layer can hide older rows from another layer.
  const sourceFilter = {
    ...filter,
    limit: Math.max(filter.limit ?? 200, 5000),
  };
  const local = store?.findActive?.(sourceFilter) || [];
  const forwarder = await findForwarderActiveRequests(sourceFilter);
  const deduped = dedupeActiveHttpRequests([...local, ...forwarder]);
  const combined = options.excludeRequestId
    ? deduped.filter((request) => request.requestId !== options.excludeRequestId)
    : deduped;
  return filterActiveHttpRequests(combined, filter);
}

export interface ServerDeps {
  /** 发布单存储。Mongo 模式由启动流程先打开再传进来，缺省用状态目录下的本地文件。 */
  releaseOrderStore?: ReleaseOrderStore;
  hostCapacityObservation?: HostCapacityObservationService;
  backupRetentionService?: import('./services/backup-retention.js').BackupRetentionService;
  ownedResourceLifecycle?: import('./services/owned-resource-task.js').OwnedResourceLifecycle;
  imageCacheGovernance?: import('./services/image-cache-governance.js').ImageCacheGovernance;
  branchLifecycleService?: BranchLifecycleService;
  stateService: StateService;
  worktreeService: WorktreeService;
  containerService: ContainerService;
  proxyService: ProxyService;
  bridgeService: BridgeService;
  shell: IShellExecutor;
  config: CdsConfig;
  /** Optional warm-pool scheduler (v3.1). */
  schedulerService?: SchedulerService;
  janitorService?: JanitorService;
  /**
   * Cluster executor registry. Passed through to createBranchRouter so the
   * deploy handler can dispatch to remote executors when present. Absent in
   * pre-cluster deployments where the router falls back to local execution.
   */
  registry?: import('./scheduler/executor-registry.js').ExecutorRegistry;
  /** Getter for the current dispatch strategy. See routes/cluster.ts. */
  getClusterStrategy?: () => 'least-branches' | 'least-load' | 'round-robin';
  /**
   * P4 Part 18 (D.3): shared storage-mode context — used by the new
   * storage-mode router to surface + mutate the running backing store
   * at runtime. Always present after initStateService runs in index.ts.
   */
  storageModeContext?: StorageModeContext;
  /** P4 Part 18 (D.3): path to the json state file, used for rollback. */
  stateFile?: string;
  engineeringPlanningStore?: EngineeringPlanningStore;
  /** 接口耗时的存储；不传时没有数据，页面会说明这台 CDS 没有开启记录。 */
  speedStore?: SpeedStore;
  /**
   * FU-02: Optional pre-initialised AuthStore backend. When provided (by
   * index.ts after calling initAuthStore()), it is used instead of the
   * default MemoryAuthStore. Supports 'memory' (default) and 'mongo'.
   */
  authStore?: AuthStore;
  /**
   * Graceful shutdown 控制器。SIGTERM handler 调 runShutdown 让 SSE drain +
   * worker abort 完成后再退出。
   */
  gracefulShutdown?: GracefulShutdownController;
  /** Resources must settle before the shared execution pools close. */
  registerResourceShutdown?: (close: () => Promise<void>) => void;
  registerOpsHistoryCheck?: (check: (since: number) => Promise<boolean>) => void;
  registerMemoryReportCheck?: (check: () => Promise<boolean>) => void;
  /** 同一服务器的维护owner、执行能力与纯状态/健康投影。 */
  selfMaintenanceRuntime?: SelfMaintenanceRuntime;
  /** Optional per-request persistent HTTP logger. Writes one Mongo document per request. */
  /** 最近一次发布给 forwarder 的路由表（路由判定查询用） */
  getPublishedRoutes?: (host?: string) => import('./forwarder/types.js').RouteRecord[];
  httpLogStore?: HttpLogSink | null;
  /** 按 Agent Key 记录的读写；没有传入时只留在内存。 */
  agentActivityStore?: AgentActivityStore;
  /** Optional persistent diagnostics logger for container/docker/system events. */
  serverEventLogStore?: ServerEventLogSink | null;
  healing?: HealingService;
  healingLogStatus?: () => HealingLogStatus;
  registerHealingHealth?: (read: HealingService['health']) => void;
  /** Serializes/fences branch container lifecycle writes. */
  branchOperationCoordinator?: BranchOperationCoordinator;
  /**
   * 探活监控（晚绑定：它在 createServer 之后才构造，index.ts 建好后回填）。
   * /healthz 据此暴露「探活循环是否停摆」——2026-09-08 前它卡死 24 小时无人知晓。
   */
  uptimeMonitor?: { getCycleHealth(): UptimeCycleHealth; getSummary?: UptimeMonitorService['getSummary'] } | null;
  routeProbeTiming?: RouteProbeTiming;
  onLocalDashboardReady?: () => void;
  deferPlanningSweep?: (start: () => void) => void;
  /** 离机审计熔断状态（healthz 暴露） */
  offhostAudit?: { breakerState(): OffHostAuditBreakerState } | null;
}

function makeToken(user: string, pass: string): string {
  return crypto.createHash('sha256').update(`cds:${user}:${pass}`).digest('hex');
}

function issueHumanSessionToken(user: string, pass: string, nowMs = Date.now()): string {
  const issuedAt = Math.floor(nowMs / 1000).toString(36);
  const signature = crypto.createHmac('sha256', pass)
    .update(`cds:human-session:v1:${user}:${issuedAt}`)
    .digest('hex');
  return `${issuedAt}.${signature}`;
}

function verifyHumanSessionToken(
  token: string | undefined,
  user: string,
  pass: string,
  ttlMs: number,
  nowMs = Date.now(),
): boolean {
  if (!token) return false;
  const [issuedAtRaw, signature, ...extra] = token.split('.');
  if (!issuedAtRaw || !signature || extra.length > 0) return false;
  const issuedAtSeconds = Number.parseInt(issuedAtRaw, 36);
  if (!Number.isSafeInteger(issuedAtSeconds)) return false;
  const ageMs = nowMs - issuedAtSeconds * 1000;
  if (ageMs < 0 || ageMs > ttlMs) return false;
  const expected = issueHumanSessionToken(user, pass, issuedAtSeconds * 1000);
  return tokenMatches(token, expected);
}

function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const actualBytes = Buffer.from(actual, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return actualBytes.length === expectedBytes.length
    && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

function isAccountCredentialRequest(req: express.Request): boolean {
  const path = req.path.replace(/^\/_cds\/api\//i, '/api/');
  if (/^\/api\/me\/devices(?:\/[^/]+\/revoke)?\/?$/i.test(path)) return true;
  if (/^\/api\/(?:identity-connections(?:\/|$)|identity\/connections\/[^/]+\/self-confirm\/?$)/i.test(path)) return true;
  if (/^\/api\/auth\/(?:recovery-requests|account-action-audit|my-sessions|account-proposals|key-notification-owners|external\/(?:github|google))(?:\/|$)/i.test(path)) return true;
  if (req.method !== 'POST' && req.method !== 'PATCH') return false;
  return /^\/api\/(?:login|auth\/(?:login|bootstrap|change-password(?:\/approval)?|users(?:\/[^/]+)?|account-actions(?:\/[^/]+\/[^/]+)?|system-password\/.*|invitations\/(?:preview|activate)))\/?$/i.test(path);
}

function normalizedSealedStoragePath(value: unknown): string | null {
  let pathname = String(value || '').split('?')[0].toLowerCase();
  if (pathname.startsWith('/_cds/api/')) pathname = pathname.slice('/_cds'.length);
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  return pathname === '/api/cds-system/sealed-storage'
    || pathname === '/api/cds-system/sealed-storage/initialize'
    ? pathname
    : null;
}

function isSealedStorageRequest(req: express.Request): boolean {
  return [req.url, req.originalUrl].some((value) => normalizedSealedStoragePath(value) !== null);
}

function normalizedDatabasePassCredentialPath(value: unknown): string | null {
  const pathname=String(value||'').split('?')[0].replace(/^\/_cds\/api\//i,'/api/').replace(/\/$/,'');
  return /^\/api\/branches\/[^/]+\/resources\/[^/]+\/database-passes\/[a-f0-9]{20}\/credentials$/i.test(pathname)?pathname:null;
}
function isDatabasePassCredentialRequest(req: express.Request): boolean {
  return [req.url,req.originalUrl].some(value=>normalizedDatabasePassCredentialPath(value)!==null);
}

function normalizedPrivateWorkspacePath(value: unknown) {
  const path = String(value ?? '').split('?')[0].replace(/^\/_cds\/api\//i, '/api/');
  if (/^\/api\/branches\/[^/]+\/resources\/[^/]+\/data\/sqlserver-read\/?$/i.test(path)) {
    return '/api/branches/:id/resources/:resourceId/data/sqlserver-read';
  }
  if (/^\/api\/branches\/[^/]+\/resources\/[^/]+\/data\/sqlserver-schema\/?$/i.test(path)) {
    return '/api/branches/:id/resources/:resourceId/data/sqlserver-schema';
  }
  if (isImprovementPath(path)) return '/api/improvements';
  const environment = /^\/api\/env(?:\/(?:[^/]+))?\/?$/i.test(path) ? '/api/env' : undefined;
  const profile = /^\/api\/build-profiles(?:\/[^/]+)?\/?$/i.test(path) ? '/api/build-profiles'
    : /^\/api\/branches\/[^/]+\/profile-overrides(?:\/[^/]+)?\/?$/i.test(path) ? '/api/branches/:branchId/profile-overrides' : undefined;
  return normalizedPlanningPath(value) ?? normalizedDesignPath(value) ?? normalizedPreviewAccessPath(value)
    ?? environment ?? profile ?? registryCredentialLogPath(path);
}

function isImprovementPath(path: string): boolean {
  return /^\/api\/improvements(?:\/|$)/i.test(path);
}

function requestPathForLogs(req: express.Request, res: express.Response): string {
  if (res.locals.cdsOperationHotspots) return req.path;
  const raw = req.originalUrl || req.url || '/';
  if (/^\/(?:_cds\/)?api\/healing(?:\/|\?|$)/i.test(raw)) {
    if (/\/healing\/observations(?:\/|\?|$)/i.test(raw)) return '/api/healing/observations';
    if (/\/healing\/live(?:\/|\?|$)/i.test(raw)) return '/api/healing/live';
    return /\/healing\/issues\/[^/?]/i.test(raw) ? '/api/healing/issues/:id' : '/api/healing/issues';
  }
  const planning = normalizedPrivateWorkspacePath(raw);
  if (planning) return planning;
  if (/^\/api\/cluster\/identity\//i.test(raw)) return raw.split('?')[0];
  if (isHostedIdentityTraffic(raw) || isOperatorTraffic(raw)) return raw.split('?')[0];
  if (!(res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails) return redactHostedSitePreviewLog(raw);
  return normalizedSealedStoragePath(req.url)
    ?? normalizedSealedStoragePath(raw)
    ?? normalizedDatabasePassCredentialPath(req.url)
    ?? normalizedDatabasePassCredentialPath(raw)
    ?? '/api/cds-system/sealed-storage';
}

function isOperatorTraffic(path: string): boolean {
  return /^\/(?:_cds\/)?api\/cds-system\/operator(?:\/|\?|$)/i.test(path);
}

function isHostedIdentityTraffic(path: string): boolean {
  return /^\/(?:_cds\/)?api\/(?:hosted-sso|oidc|auth\/passkeys)(?:\/|\?|$)/i.test(path)
    || /^\/login\?.*\bchoose_account=1(?:&|$)/i.test(path);
}

function requiresSensitivePasskey(method: string, rawPath: string): boolean {
  const path = rawPath.replace(/\/+$/, '').toLowerCase();
  if (method === 'GET' || method === 'HEAD') {
    return /^\/api\/branches\/[^/]+\/(effective-env\/reveal|resources\/[^/]+\/(connection-string|database-passes\/[^/]+\/credentials))$/.test(path);
  }
  if (method === 'PUT') return /^\/api\/auth\/users\/[^/]+\/projects$/.test(path);
  if (method === 'PATCH') return /^\/api\/auth\/users\/[^/]+$/.test(path);
  return method === 'POST' && /^\/api\/releases\/(branches\/[^/]+\/runs|runs\/[^/]+\/(retry|rollback)|orders|orders\/[^/]+\/items\/[^/]+\/retry|environments\/[^/]+\/rollback|batches\/[^/]+\/(start|targets\/[^/]+\/(retry|rollback)))$/.test(path);
}

function requestHeadersForLogs(req: express.Request, res: express.Response): Record<string, string> {
  if ((res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails) return {};
  const headers = redactHeaders(req.headers) ?? {};
  if (headers.referer && /\/api\/(?:hosted-sso|oidc)|choose_account=1/i.test(headers.referer)) headers.referer = headers.referer.split('?')[0];
  return headers;
}

function legacyAuthUser(username: string, authMode: 'disabled' | 'basic'): CdsUser {
  const now = new Date().toISOString();
  return {
    id: authMode === 'basic' ? `basic:${username}` : 'anonymous',
    githubId: authMode === 'basic' ? -2 : -1,
    username,
    githubLogin: '',
    authProvider: authMode === 'basic' ? 'legacy' : 'local',
    name: username,
    email: null,
    avatarUrl: null,
    orgs: [],
    orgsCheckedAt: now,
    isSystemOwner: authMode === 'basic',
    status: 'active',
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function shortText(value: unknown, max = 1200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Walk the Express router stack and collect every path string registered.
 * Used by /healthz to verify critical SPA routes are actually mounted —
 * if a refactor accidentally drops installSpaFallback(), users see a
 * blanket 404 even though the process is up. We want healthz to fail
 * loudly in that case so the post-restart probe in exec_cds.sh aborts
 * the deploy.
 *
 * Catches:
 *   - exact paths registered via app.get('/foo', ...)
 *   - the wildcard '*' registered by installSpaFallback (covers all SPA paths)
 *   - paths nested under app.use('/api', router) — best-effort, we walk
 *     into sub-routers when the layer exposes a `.handle.stack`.
 */
function collectRegisteredPaths(app: express.Express): Set<string> {
  const paths = new Set<string>();
  const stack = (app as unknown as { _router?: { stack: Layer[] } })._router?.stack;
  if (!stack) return paths;
  walkLayers(stack, '', paths);
  return paths;
}

interface Layer {
  route?: { path: string };
  name?: string;
  regexp?: RegExp;
  handle?: { stack?: Layer[] };
}

function walkLayers(layers: Layer[], prefix: string, out: Set<string>): void {
  for (const layer of layers) {
    if (layer.route?.path !== undefined) {
      // Express 4 stores the literal pattern on layer.route.path, including
      // the catch-all '*' registered by installSpaFallback().
      out.add(prefix + layer.route.path);
    } else if (layer.name === 'router' && layer.handle?.stack) {
      // Nested router (mounted via app.use('/prefix', router)). The mount
      // path isn't directly available; for /healthz purposes we only need
      // top-level paths, so we recurse without prefix tracking.
      walkLayers(layer.handle.stack, prefix, out);
    }
  }
}

/**
 * Make a minimal HTTP GET against 127.0.0.1:port to verify a route serves
 * an HTML page. Used by /healthz?probe=routes for the post-restart self-probe.
 *
 * 1s timeout per probe so a wedged route can't hang healthz indefinitely.
 * Auto-redirect handling is OFF (redirects to /login etc. are valid 302
 * responses for our purposes — we just check the route is registered and
 * not blanket-404).
 */
/**
 * Best-effort GET that parses JSON. Used by topology aggregator to probe
 * forwarder + admin daemons. Caller catches any error to fall back to
 * "alive=false".
 */
function httpGetJson(url: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (err) {
      return reject(err as Error);
    }
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port) || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { 'User-Agent': 'cds-topology-probe', Connection: 'close' },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); }
          catch (err) { reject(err as Error); }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

// ── Activity Stream (SSE broadcast for API operation monitor) ──
export interface ActivityEvent {
  id: number;
  requestId?: string;
  ts: string;
  method: string;
  path: string;
  status: number;
  duration: number;
  source: 'user' | 'ai';
  /** Event type: 'cds' for dashboard API calls, 'web' for proxied website access */
  type?: 'cds' | 'web';
  /** AI agent name if source is 'ai' */
  agent?: string;
  /** Chinese label describing what this API does */
  label?: string;
  /** Request body summary (first 500 chars of JSON) */
  body?: string;
  /** Response error summary for 4xx/5xx, parsed from JSON/text body when available */
  errorSummary?: string;
  /** Query string params */
  query?: string;
  /** Branch ID extracted from path (for AI occupation tracking) */
  branchId?: string;
  /** Branch tags for activity display (resolved server-side to avoid timing issues) */
  branchTags?: string[];
  /** Build profile ID that handled the request (e.g. 'api', 'admin') */
  profileId?: string;
  /** Remote address of the client */
  remoteAddr?: string;
  /** User-Agent header */
  userAgent?: string;
  /** Referer header */
  referer?: string;
}

/** Map API path patterns to Chinese labels */
export function buildDesignReviewCandidatesList(
  users: ReadonlyArray<{
    id: string;
    status?: string;
    isSystemOwner?: boolean;
    isAdministrator?: boolean;
    name?: string;
    username?: string;
    githubLogin?: string;
  }>,
  projectId: string,
  isProjectMember: (user: { id: string; status?: string; isSystemOwner?: boolean }, projectId: string) => boolean,
  basicSystemAccount?: { id: string; name?: string; username?: string } | null,
): Array<{ id: string; label: string }> {
  const candidates = users
    .filter(user => user.status === 'active' && (isSystemAdministrator(user) || isProjectMember(user, projectId)))
    .map(user => ({ id: user.id, label: user.name || user.username || user.githubLogin || user.id }));
  if (basicSystemAccount) {
    candidates.push({
      id: basicSystemAccount.id,
      label: basicSystemAccount.name || basicSystemAccount.username || '系统管理员',
    });
  }
  return [...new Map(candidates.map(person => [person.id, person])).values()];
}

export function resolveApiLabel(method: string, path: string): string {
  // Normalize: remove /api prefix, trim trailing slash
  const p = path.replace(/^\/api/, '').replace(/\/$/, '')
    .replace(/^\/cluster\/identity\/map-connections(?=\/|$)/, '/cds-system/connections');
  if (method === 'POST' && /^\/auth\/system-password\/[^/]+\/confirm$/.test(p)) return '确认变更系统账号口令';
  if (method === 'POST' && /^\/auth\/recovery-requests\/[^/]+\/verify$/.test(p)) return '核实需恢复的身份';
  if (method === 'POST' && /^\/auth\/recovery-requests\/[^/]+\/approve$/.test(p)) return '确认签发身份恢复链接';
  if (method === 'GET' && /^\/auth\/users\/[^/]+\/impact$/.test(p)) return '估算账号操作影响';
  if (method === 'GET' && /^\/auth\/account-proposals\/[^/]+$/.test(p)) return '回读设备提交的账号提案';
  if (method === 'GET' && /^\/auth\/external\/(github|google)\/(start|callback)$/.test(p)) return '验证第三方登录身份';
  if (method === 'DELETE' && /^\/auth\/external\/(github|google)\/link$/.test(p)) return '解除本人第三方身份绑定';
  if (method === 'POST' && /^\/auth\/external\/(github|google)\/start$/.test(p)) return '发起第三方账号激活';
  if (method === 'POST' && /^\/auth\/account-actions\/[^/]+\/confirm$/.test(p)) return '确认账号操作';
  if (method === 'POST' && /^\/auth\/account-actions\/[^/]+\/(reject|cancel)$/.test(p)) return '关闭账号操作申请';
  if (method === 'PATCH' && /^\/dts\/policies\/[^/]+$/.test(p)) return '调整账号同步规则';
  if (/^\/dts\/runs\/[^/]+(?:\/(?:pause|resume|cancel))?$/.test(p)) return method === 'GET' ? '查看同步进度' : '管理同步任务';

  const key = `${method} ${p}`;
  if (staticMap[key]) return staticMap[key];

  for (const [regex, label] of patterns) {
    if (regex.test(key)) return label;
  }

  return '';
}

// 启动时的路由审计和每笔活动共用一份规则，避免逐请求重建数百个正则和元组。
// 共享正则不得带 g/y 标记，以免 lastIndex 跨请求漂移。
const { staticMap, patterns } = buildApiLabelIndex();
function buildApiLabelIndex() {
  // Static exact matches
  const staticMap: Record<string, string> = {
    'GET /speed': '查看接口快慢',
    'GET /speed/memory': '查看内存排队与休眠趋势',
    'PUT /speed/standards': '修改速度标准',
    'GET /dts/capabilities': '查看同步能力',
    'GET /dts/connections': '列出数据连接',
    'POST /dts/connections': '登记数据连接',
    'PUT /dts/engine': '连接传输服务',
    'POST /dts/plans': '比较同步差异',
    'POST /dts/runs': '开始数据同步',
    'GET /dts/runs': '列出同步任务',
    'GET /dts/policies': '查看账号同步',
    'POST /dts/policies': '启用账号同步',
    'POST /cluster/identity/resolve': '校验集群身份',
    'POST /cluster/identity/exchange': '交接集群登录',
    'GET /cluster/identity/status': '读取身份同步',
    'PUT /cluster/identity/config': '配置集群身份',
    'GET /cluster/identity/login': '登录集群成员',
    'GET /improvements': '查看优化报告',
    'POST /improvements': '发布优化报告',
    'GET /host-capacity/observation': '查看容量观测',
    'GET /host-capacity/sampling': '查看容量采样',
    'PUT /host-capacity/sampling': '配置容量采样',
    'POST /host-capacity/sampling/run': '执行容量采样',
    'GET /acceptance/health': '检查验收服务',
    'GET /acceptance/templates': '列出测试清单',
    'POST /acceptance/templates': '发布测试清单',
    'GET /acceptance/tasks': '列出验收任务',
    'POST /acceptance/tasks': '创建验收任务',
    'GET /acceptance/matrix': '查看历史矩阵',
    'GET /janitor/backups': '预览备份回收',
    'GET /janitor/backups/state': '查询备份回收',
    'GET /janitor/backups/owners': '查询备份归属',
    'POST /janitor/backups/adopt': '登记备份归属',
    'POST /janitor/backups/reconcile': '执行备份回收',
    'POST /janitor/backups/cancel': '停止备份回收',
    'GET /janitor/tasks': '预览验收退役',
    'GET /janitor/tasks/state': '查询验收退役',
    'POST /janitor/tasks/reconcile': '执行验收退役',
    'POST /janitor/tasks/cancel': '停止验收退役',
    'GET /janitor/tasks/data-cases': '查询历史数据',
    'POST /janitor/tasks/data-cases/:id/confirm': '登记数据处置',
    'GET /janitor/tasks/images': '预览镜像回收',
    'GET /janitor/tasks/images/state': '查询镜像回收',
    'GET /janitor/tasks/images/owners': '查询镜像归属',
    'POST /janitor/tasks/images/adopt/preview': '预检镜像归属',
    'POST /janitor/tasks/images/adopt': '登记镜像归属',
    'POST /janitor/tasks/images/reconcile': '执行镜像回收',
    'POST /janitor/tasks/images/cancel': '停止镜像回收',
    'GET /code-reviews/branches': '列出审查分支',
    // shared 基础设施服务远程主机（系统级，2026-05-06）
    'GET /cds-system/remote-hosts': '列出远程主机',
    'POST /cds-system/remote-hosts': '登记远程主机',
    // CDS 配对连接（系统级，2026-05-06）
    'POST /cds-system/connections/issue': '生成配对密钥',
    'POST /cds-system/connections/accept': '接受配对请求',
    'GET /cds-system/connections/authorize': '查看 MAP 授权',
    'POST /cds-system/connections/authorize': '批准 MAP 配对',
    'POST /cds-system/connections/token': '兑换 MAP 授权',
    // 项目级资源占用排行（系统级运维视图，2026-06-23）
    'GET /cds-system/resource-usage': '查看资源占用',
    // 自建存活监控 / 状态页（2026-07-27）
    'GET /uptime/perception': '查看感知结果',
    'POST /uptime/perception/respond': '登记感知处理',
    'GET /uptime/summary': '查看存活总览',
    'GET /uptime/incidents': '列出存活故障',
    'GET /uptime/incidents/:id': '查看故障通知上下文',
    // 监控中心自定义监控（2026-09-08）
    'GET /uptime/monitors': '列出自定义监控',
    'POST /uptime/monitors': '新增自定义监控',
    'POST /uptime/monitors/test': '试探自定义监控',
    'GET /cds-system/alarm-channels': '列出通知通道',
    'POST /cds-system/alarm-channels': '新增通知通道',
    // 快捷提 bug（Ctrl+B 全局面板，2026-07-27）
    'POST /bug-reports': '提交缺陷反馈',
    'GET /bug-reports': '列出缺陷反馈',
    // 定时任务（含 2026-07-29 新增的 release 动作 = 自动发布规则）
    'GET /scheduled-jobs': '列出定时任务',
    'POST /scheduled-jobs': '创建定时任务',
    'GET /scheduled-jobs/runs': '列出任务运行',
    'GET /cds-system/platform-tasks': '列出平台任务',
    'POST /scheduled-jobs/check-target': '试运行任务动作',
    'PATCH /scheduled-jobs/:id': '更新定时任务',
    'DELETE /scheduled-jobs/:id': '删除定时任务',
    'POST /scheduled-jobs/:id/run': '立即执行任务',
    'POST /scheduled-jobs/:id/recover': '核实任务产物',
    // 服务端站内信账本（2026-07-29）
    'GET /notices': '列出站内信',
    'POST /notices': '记录站内信',
    'POST /notices/read-all': '全部标已读',
    'POST /notices/:id/dismiss': '忽略站内信',
    'GET /cds-system/integrations/bug-report': '查看缺陷转发接入',
    'PUT /cds-system/integrations/bug-report': '保存缺陷转发接入',
    'DELETE /cds-system/integrations/bug-report': '清除缺陷转发接入',
    'POST /cds-system/integrations/bug-report/authorize': '接收 MAP 缺陷转发授权',
    'POST /cds-system/integrations/bug-report/test': '测试缺陷转发接入',
    'GET /cds-system/connections': '列出配对连接',
    'GET /instance-catalog': '查看主备 CDS 实例目录',
    'GET /cds-system/network-topology': '查询网络拓扑',
    'GET /cds-system/offsite-backup': '查询离机备份配置',
    'PUT /cds-system/offsite-backup': '保存离机备份配置',
    'POST /cds-system/offsite-backup/test': '实测离机备份配置',
    'GET /cds-system/sealed-storage': '查询密封存储',
    'POST /cds-system/sealed-storage/initialize': '初始化密封存储',
    'GET /cds-system/github/webhook-deliveries': '列出 Webhook 日志',
    'GET /cds-system/github/app-whitelist': '获取 GitHub 白名单',
    'PUT /cds-system/github/app-whitelist': '更新 GitHub 白名单',
    // 发布控制面（preview → release，2026-06-10）
    'GET /releases/targets': '列出发布目标',
    'POST /releases/projects/:projectId/discover': '检测项目可用发布策略',
    'POST /releases/targets': '创建发布目标',
    'POST /releases/targets/local-prod': '创建本机生产发布目标',
    'PATCH /releases/targets/:id': '更新发布目标',
    'DELETE /releases/targets/:id': '删除发布目标',
    'POST /releases/targets/:id/archive': '归档发布目标并保留审计证据',
    'GET /releases/targets/:id/changes': '查看发布目标变更历史',
    'GET /releases/targets/:id/remote-state': '查看远端发布现场',
    'GET /releases/targets/:id/disk-diagnosis': '目标磁盘只读诊断',
    'POST /releases/targets/:id/reclaim': '回收远端发布产物',
    'POST /releases/branches/:branchId/preflight': '执行发布前检查',
    'POST /releases/branches/:branchId/runs': '启动分支发布',
    'GET /releases/runs': '列出发布记录',
    'GET /releases/runs/:id': '查看发布记录',
    'POST /releases/runs/:id/rollback': '回滚发布记录',
    'POST /releases/runs/:id/retry': '重试发布记录',
    // 取消在途发布（阶段一 · 止血）：路由与 label 同期落地，避免又漏一条。
    'POST /releases/runs/:id/cancel': '取消进行中发布',
    'GET /releases/runs/:id/stream': '订阅发布日志流',
    'GET /releases/batches': '列出发布批次',
    'GET /releases/batches/accepted-versions': '列出验收版本',
    'POST /releases/batches': '创建发布批次',
    'GET /releases/batches/:id': '查看发布批次',
    'POST /releases/batches/:id/preflight': '批次发布预检',
    'POST /releases/batches/:id/start': '执行发布批次',
    'POST /releases/batches/:id/cancel': '取消发布批次',
    'POST /releases/batches/:id/refresh': '核对批次版本',
    'POST /releases/batches/:id/targets/:targetId/retry': '重试失败目标',
    'POST /releases/batches/:id/targets/:targetId/rollback': '恢复目标原版',
    'GET /releases/center': '查看发布中心',
    'GET /releases/hub': '查看发布总览',
    'GET /releases/overview': '查看全部项目发布状态',
    'GET /releases/history': '查询发布历史',
    'GET /releases/runs/:id/logs': '查看完整发布输出',
    'GET /releases/targets/:id/preview': '对比上线差异',
    'GET /releases/orders': '列出发布单',
    'POST /releases/orders': '创建发布单',
    'POST /releases/orders/preflight': '发布单发布前检查',
    'POST /releases/orders/:id/approve': '批准发布单环境',
    'POST /releases/orders/:id/reject': '驳回发布单环境',
    'POST /releases/orders/:id/cancel': '取消发布单',
    'POST /releases/orders/:id/items/:targetId/retry': '重发单个环境',
    'POST /releases/environments/:id/rollback': '回滚环境版本',
    'POST /releases/environments/:id/index-recheck': '重新检查环境',
    'GET /releases/governance': '查看发布审批',
    'GET /releases/approval-inbox': '查看环境审批列表',
    'GET /releases/authorizations/:id': '查看单笔发布审批',
    'POST /releases/targets/:id/governance/enable': '启用发布审批',
    'POST /releases/targets/:id/conflict-check': '核验真实冲突',
    'POST /releases/targets/:id/authorizations': '申请发布批准',
    'POST /releases/authorizations/:id/recheck': '复核发布主干',
    'POST /releases/authorizations/:id/approve': '批准发布申请',
    'POST /releases/authorizations/:id/reject': '拒绝发布申请',
    'POST /releases/authorizations/:id/revoke': '撤销发布批准',
    'POST /releases/targets/:id/merge-back': '关联回并PR',
    'POST /releases/merge-backs/:id/refresh': '刷新回并状态',
    'GET /deployment-runs': '列出部署运行',
    'GET /deployment-versions': '列出部署版本',
    'GET /projects/:id/delivery': '查看项目交付模式',
    'PUT /projects/:id/delivery': '更新项目交付模式',
    'GET /projects/:id/db-isolation': '查看数据库隔离',
    'PUT /projects/:id/db-isolation': '设置数据库隔离',
    'GET /branches/:id/db-probe': '实测数据库连接',
    'GET /branches/:id/index-plan': '检查待建索引',
    'POST /branches/:id/index-plan/apply': '确认建索引',
    'GET /index-apply-jobs/:jobId': '查看建索引进度',
    'GET /branches/:id/index-apply-audits': '建索引记录',
    'GET /projects/:projectId/index-plan-summaries': '待建索引摘要',
    'GET /projects/:id/db-ledger': '查看数据台账',
    'POST /projects/:id/db-ledger/scan': '扫描补录派生库',
    'POST /projects/:id/db-ledger/:entryId/backup': '备份派生库',
    'POST /projects/:id/db-ledger/:entryId/backups/:backupId/verify': '演练验证备份',
    'DELETE /projects/:id/db-ledger/:entryId': '丢弃派生库',
    'GET /branches/:id/db-ledger': '查看分支派生库',
    'POST /branches/:id/db-init/:profileId': '克隆分支独立库',
    'GET /projects/:id/db-ledger/:entryId/write-back/preview': '预览回写',
    'POST /projects/:id/db-ledger/:entryId/write-back': '回写派生库',
    'POST /projects/:id/db-ledger/:entryId/write-backs/:wbId/rollback': '回退回写',
    'POST /projects/:id/managed-plan': '生成托管部署计划',
    'GET /branches': '获取系统状态信息',
    'POST /branches': '注册新分支',
    'GET /remote-branches': '获取远程分支',
    'GET /build-profiles': '获取构建配置',
    'POST /build-profiles': '创建构建配置',
    'GET /routing-rules': '获取路由规则',
    'POST /routing-rules': '创建路由规则',
    'GET /env': '获取环境变量',
    'PUT /env': '批量设置环境变量',
    'POST /env/categorize': '整理环境变量',
    'POST /validate-runtime': '试运行验证配置',
    'POST /detect-runtime': '检测仓库技术栈',
    'GET /config': '获取全局配置',
    'GET /infra': '获取基础设施列表',
    'GET /infra/catalog': '获取基建目录',
    'GET /infra/discover': '发现基础设施',
    'POST /infra': '添加基础设施',
    'POST /infra/quickstart': '快速初始化基础设施',
    'GET /docker-images': '获取 Docker 镜像',
    'POST /cleanup': '清理已停止容器',
    'POST /cleanup-orphans': '清理孤儿容器',
    'POST /branches/cleanup-damaged-containers': '清理损坏容器',
    'POST /branches/cleanup-stopped': '清理已停止分支',
    'POST /branches/cleanup-orphan-containers': '清理孤儿容器',
    'POST /prune-stale-branches': '清理过期分支',
    'POST /factory-reset': '恢复出厂设置',
    'GET /check-updates': '检查远程更新',
    'POST /quickstart': '快速开始配置',
    'GET /mirror': '获取镜像配置',
    'PUT /mirror': '更新镜像配置',
    'POST /import-config': '导入配置',
    'POST /build-profiles/bulk-set-modes': '批量设置部署命令',
    'GET /export-config': '导出配置',
    'GET /reports': '列出验收报告',
    'GET /reports/video-backfill': '统计视频标记',
    'POST /reports/video-backfill': '补齐视频标记',
    'GET /reports/overview': '验收主页聚合',
      'GET /reports/pipeline': '验收流水线总览',
    'POST /reports': '创建验收报告',
    'POST /reports/assets': '上传验收截图',
    'GET /report-folders': '列出报告文件夹',
    'POST /report-folders': '新建报告文件夹',
    'POST /peer-sync/handshake': 'peer-sync 配对握手',
    'POST /peer-sync/handshake/confirm': 'peer-sync 握手确认',
    'POST /peer-sync/handshake/finalize': 'peer-sync 握手完成',
    'POST /peer-sync/handshake/cancel': 'peer-sync 握手取消',
    'GET /peer-sync/ping': 'peer-sync 连通自检',
    'GET /peer-sync/capabilities': 'peer-sync 能力查询',
    'POST /peer-sync/admin/pairing-codes': '生成 peer-sync 配对码',
    'GET /peer-sync/admin/nodes': '列出 peer-sync 节点',
    'GET /cache/status': '查看缓存状态',
    'POST /cache/repair': '修复缓存挂载',
    'GET /cache/export': '导出缓存包',
    'POST /cache/import': '导入缓存包',
    'POST /cache/purge': '清空缓存目录',
    'GET /proxy-log': '查看转发日志',
    'GET /proxy-log/stream': '订阅转发日志流',
    'GET /http-logs': '查看 HTTP 请求日志',
    'GET /http-logs/active': '查看运行中 HTTP 请求',
    'GET /http-logs/slow': '查看慢 HTTP 请求排行',
    'GET /perf/overview': '查看性能概览',
    'GET /server-events': '查看服务器/容器事件日志',
    'GET /cds-system/alarm-deliveries': '查看通知记录',
    'GET /config-snapshots': '列出配置快照',
    'POST /config-snapshots': '手动保存配置快照',
    'GET /destructive-ops': '列出破坏性操作',
    'GET /legacy-cleanup/status': '查看 default 遗留状态',
    'POST /legacy-cleanup/rename-default': '迁移 default 项目',
    'POST /legacy-cleanup/cleanup-residual': '清理 default 残留',
    'GET /export-skill': '导出技能配置',
    'GET /bootstrap/presets': '列出初始化预设',
    'GET /agent/setup.md': '读取智能体接入与任务说明',
    'GET /agent/setup.json': '读取智能体接入版本与技能选择',
    'GET /skills/bundles': '列出角色套装',
    'GET /skills/cds-pack/download': '下载 CDS 技能包',
    'POST /import-and-init': '导入并初始化',
    'GET /self-branches': '获取自身分支',
    'GET /self-status': '获取自更新状态',
    'GET /self-status/stream': '订阅自更新状态',
    'GET /cds-events': '订阅 CDS 事件流',
    'POST /self-refresh': '触发自更新刷新',
    'GET /cds-system/operator/capabilities': '查看当前凭据可申请的运维操作',
    'GET /cds-system/operator/mine': '找回本凭据的运维执行回执',
    'GET /cds-system/operator/ops': '列出运维控制台操作',
    'POST /cds-system/operator/run': '执行运维控制台操作',
    'POST /cds-system/operator/request': '发起运维操作审批请求',
    'GET /cds-system/operator/requests': '列出运维审批请求',
    'GET /cds-system/docker-networks': '查看 Docker 分支网络容量',
    'POST /self-update': '自我更新',
    'POST /self-restart': '重启当前 CDS 精确版本',
    'POST /login': '用户登录',
    'POST /logout': '用户登出',
    'GET /ai/pending': '查看待处理 AI 请求',
    'GET /ai/sessions': '查看 AI 会话',
    'GET /ai/pairing-stream': '订阅 AI 配对事件',
    'POST /ai/request-access': 'AI 请求连接',
    'GET /bridge/connections': '查看 Bridge 连接',
    'POST /bridge/heartbeat': 'Bridge 心跳',
    'POST /bridge/result': 'Bridge 上报结果',
    'POST /bridge/navigate-request': 'AI 请求用户导航',
    'POST /bridge/handshake-request': '创建 Bridge 握手请求',
    'POST /bridge/start-session': 'AI 开始操作页面',
    'POST /bridge/end-session': 'AI 操作完成',
    'POST /github/webhook': 'GitHub 推送 Webhook',
    'POST /github/webhook/self-test': 'GitHub Webhook 自测',
    'GET /github/app': '查询 GitHub App 配置',
    'GET /github/installations': '列出 GitHub App 安装',
    'GET /github/oauth/status': '查询 GitHub OAuth 状态',
    'DELETE /github/oauth': '解除 GitHub OAuth',
    'GET /github/repos': '列出 GitHub 仓库',
    'POST /github/oauth/device-start': 'GitHub 设备授权发起',
    'POST /github/oauth/device-poll': 'GitHub 设备授权轮询',
    'GET /auth/github/login': 'GitHub 登录跳转',
    'GET /auth/github/callback': 'GitHub 登录回调',
    'POST /auth/logout': '退出登录',
    'GET /auth/status': '获取认证状态',
    'GET /auth/public-status': '获取公开认证能力',
    'GET /auth/sso/public-config': '获取公开 SSO 能力',
    'GET /auth/sso/start': '发起 SSO 登录',
    'POST /auth/sso/exchange': '兑换 SSO 一次性票据',
    'POST /auth/sso/logout': '退出 SSO 登录',
    'GET /auth/sso/config': '读取 SSO 配置',
    'PUT /auth/sso/config': '保存 SSO 配置',
    'GET /auth/passkeys/status': '查询通行密钥',
    'POST /auth/passkeys/register/options': '发起密钥绑定',
    'POST /auth/passkeys/register/verify': '验证密钥绑定',
    'POST /auth/passkeys/login/options': '发起免密登录',
    'POST /auth/passkeys/login/verify': '验证免密登录',
    'POST /auth/passkeys/logout-everywhere': '退出所有站点',
    'GET /hosted-sso/panel/status': '查询项目 CDS 登录',
    'GET /hosted-sso/panel/session': '检查预览登录会话',
    'POST /hosted-sso/panel/check': '核验绑定查询',
    'GET /hosted-sso/panel/start': '跳转项目登录入口',
    'GET /hosted-sso/project-ready': '查询正式登录',
    'GET /hosted-sso/google/ready': '检查 Google 登录配置',
    'GET /hosted-sso/google/authorize': '发起 Google 身份验证',
    'GET /hosted-sso/google/callback': '接收 Google 身份验证结果',
    'POST /hosted-sso/google/exchange': '兑换 Google 身份凭据',
    'GET /hosted-sso/project-session': '检查项目会话',
    'GET /hosted-sso/sites': '列出站点授权',
    'GET /instance-mode': '获取实例模式',
    'POST /auth/login': '本地账号登录',
    'GET /auth/bootstrap-status': '查询首启引导状态',
    'POST /auth/bootstrap': '创建首个本地账号',
    'POST /auth/change-password': '修改密码',
    'POST /auth/change-password/approval': '发起改密审批',
    'GET /auth/users': '列出用户',
    'POST /auth/users': '创建本地账号',
    'GET /auth/activity': '查看用户操作痕迹',
    'GET /auth/account-actions': '查看账号操作申请',
    'GET /auth/account-action-audit': '查看账号审批审计',
    'GET /auth/my-sessions': '查看本人登录会话',
    'POST /auth/account-action-audit/backfill': '补录历史账号事件',
    'POST /auth/account-actions': '登记账号操作申请',
    'GET /auth/sign-in-notice': '查看本人退出原因',
    'GET /auth/system-password': '读取系统账号状态',
    'POST /auth/system-password/prepare': '登记系统账号口令变更',
    'POST /auth/invitations/preview': '核对账号邀请',
    'POST /auth/invitations/activate': '激活受邀请的账号',
    'POST /auth/recovery-requests': '登记身份恢复申请',
    'GET /auth/recovery-requests': '查看身份恢复申请',
    'GET /auth/key-notification-owners': '查看 Key 通知归属',
    'POST /auth/key-notification-owners/assign': '确认 Key 通知交接',
    'POST /auth/account-proposals': '登记智能体账号提案',
    // 用户 / 系统基础信息
    'GET /me': '获取当前用户',
    'GET /me/devices': '查看本人设备',
    'GET /status': '获取系统状态',
    'GET /healthz': '健康检查',
    'GET /self-check': 'CDS 自检',
    'GET /host-stats': '获取主机状态',
    'GET /cds-system/perf-health': '运维健康观测',
    'GET /cds-system/diagnostics/main-thread': '主线程诊断',
    'GET /cds-system/diagnostics/operation-hotspots': '查看操作耗时和服务负载',
    'GET /cds-system/diagnostics/ops-trend': '查看主机负载和构建队列趋势',
    'GET /cds-system/diagnostics/ops-events': '查看构建、部署和版本更新事件',
    'GET /cds-system/diagnostics/ops-visits': '查看浏览器分版本耗时',
    'GET /cds-system/diagnostics/browser-evidence': '浏览器观测记录',
    'POST /client-performance': '页面性能观测',
    'POST /healing/observations': '上报页面异常',
    'GET /healing/live': '查看实时感知',
    'GET /perception/live': '查看 MAP 感知与自愈回执',
    'GET /healing/issues': '查看自愈问题池',
    'GET /healing/issues/:id': '查看只读诊断记录',
    'POST /cds-system/diagnostics/cpu-profile': '采样主线程CPU',
    'GET /state-stream': '订阅状态流',
    'GET /activity-stream': '订阅活动流',
    'GET /cli-version': '获取 CLI 版本',
    'GET /preview-mode': '获取预览模式',
    'PUT /preview-mode': '设置预览模式',
    'GET /tab-title': '获取标签页标题',
    'PUT /tab-title': '更新标签页标题',
    'GET /comment-template': '获取 PR 评论模板',
    'PUT /comment-template': '更新 PR 评论模板',
    'POST /comment-template/preview': '预览 PR 评论模板',
    // 项目
    'GET /projects': '列出项目',
    'POST /projects': '创建项目',
    'POST /cleanup-cross-project-services': '清理跨项目服务',
    'POST /compose/lint': '对 compose 做拓扑体检',
    'GET /branches/:id/service-graph': '分支服务关系图与体检',
    'GET /branches/:id/route-lookup': '路由判定查询（转发器 vs master 兜底）',
    'GET /branches/:id/references': '分支引用分区（地址类环境变量与跨项目引用）',
    'GET /overview/topology': '全局概览：各项目关系与体检',
    'PUT /branches/:id/references/:key': '切换某条引用指向的项目 / 服务 / 分支',
    'GET /pending-imports': '列出待导入项目',
    'POST /projects/:id/pending-import': '提交待导入配置',
    'GET /access-requests': '列出授权申请',
    'GET /projects/:id/activity-logs': '获取项目活动日志',
    'GET /projects/:id/identity-history': '查看设置记录',
    'GET /projects/:id/recent-auto-deploys': '查看自动部署历史',
    'GET /projects/:id/preview-mode': '获取项目预览模式',
    'PUT /projects/:id/preview-mode': '更新项目预览模式',
    'GET /projects/:id/comment-template': '获取项目评论模板',
    'PUT /projects/:id/comment-template': '更新项目评论模板',
    'GET /projects/:id/branch-groups': '获取分支分组',
    'PUT /projects/:id/branch-groups': '保存分支分组',
    'GET /projects/:id/agent-profile': '获取项目 Agent 角色',
    'PUT /projects/:id/agent-profile': '更新项目 Agent 角色',
    'POST /projects/:id/align-deploy-modes': '对齐全部分支运行模式',
    'GET /projects/:id/agent-sessions': '列出项目 Agent 会话',
    // 调度 / 集群
    'GET /scheduler/state': '获取调度器状态',
    'PUT /scheduler/enabled': '启停调度器',
    'PUT /scheduler/config': '更新调度器配置',
    'GET /strategy': '获取调度策略',
    'PUT /strategy': '更新调度策略',
    'GET /cluster/status': '获取集群状态',
    'GET /cluster/build-gate': '获取构建并发闸',
    'PUT /cluster/build-gate': '调整构建并发上限',
    'GET /cluster/build-gate/health': '获取构建闸健康',
    'GET /cluster/strategy': '获取集群调度策略',
    'PUT /cluster/strategy': '更新集群调度策略',
    'POST /cluster/join': '加入集群',
    'POST /cluster/leave': '离开集群',
    'POST /cluster/issue-token': '签发集群连接码',
    'GET /connections': '查看集群连接',
    'POST /heartbeat': '集群心跳',
    'POST /join': '加入集群',
    'POST /leave': '离开集群',
    'POST /issue-token': '签发集群令牌',
    'POST /result': '上报任务结果',
    'POST /executors/register': '注册执行器',
    'GET /executors/capacity': '获取执行器容量',
    'GET /executors': '列出执行器',
    'POST /detect-stack': '探测技术栈',
    // 存储模式
    'GET /storage-mode': '获取存储模式',
    'POST /storage-mode/switch-to-json': '切换到 JSON 存储',
    'POST /storage-mode/switch-to-mongo': '切换到 Mongo 存储',
    'POST /storage-mode/test-mongo': '测试 Mongo 连接',
    // Global / 自更新 / 其他
    'GET /global-agent-keys': '列出全局 Agent Keys',
    'POST /global-agent-keys': '创建全局 Agent Key',
    'GET /global-agent-keys/catalog': '列出全部 Agent Key',
    'POST /self-update-dry-run': '自更新预检',
    'POST /self-force-sync': '自更新强制更新',
    'POST /accept-invite': '接受邀请',
    'GET /self-update-history': '获取自更新完整历史',
    // 数据迁移
    'GET /data-migrations': '列出数据迁移',
    'POST /data-migrations': '创建数据迁移',
    'GET /data-migrations/my-key': '获取迁移密钥',
    'GET /data-migrations/peers': '列出迁移伙伴',
    'POST /data-migrations/peers': '创建迁移伙伴',
    'POST /data-migrations/check-tools': '检查迁移工具',
    'POST /data-migrations/install-tools': '安装迁移工具',
    'POST /data-migrations/list-collections': '列出集合',
    'POST /data-migrations/list-databases': '列出数据库',
    'POST /data-migrations/local-dump': '本地导出',
    'POST /data-migrations/local-restore': '本地导入',
    'POST /data-migrations/test-connection': '测试 Mongo 连接',
    'POST /data-migrations/test-tunnel': '测试 SSH 隧道',
    // 工作空间
    'GET /workspaces': '列出工作空间',
    'POST /workspaces': '创建工作空间',
    'POST /client-events': '记录客户端事件',
    'GET /credentials/self-check': '自检认证凭据',
    'GET /identity/overview': '查看身份与授权概览',
    'POST /identity/user-credentials': '签发用户凭据',
    'POST /identity/project-credentials': '签发项目凭据',
    'GET /identity/whoami': '查看当前身份',
    'POST /identity/grants': '创建访问授权',
    'GET /code-reviews/settings': '查看代码评审设置',
    'PUT /code-reviews/settings': '保存代码评审设置',
    'GET /code-reviews/capabilities': '查看代码评审能力',
    'GET /code-reviews': '列出代码评审',
    'POST /code-reviews': '发起代码评审',
    'POST /code-reviews/reports': '提交代码评审报告',
    'GET /janitor/deployment-sources': '查看清理任务的部署来源',
    'POST /preview-dispatch': '查询预览调度结果',
    'GET /env/audit': '查看环境变量审计记录',
    'GET /loading-pages/cds-waiting-room/preview': '预览等待页面',
    'GET /loading-pages/cds-waiting-room-legacy/preview': '预览旧版等待页面',
    'GET /loading-pages/branch-gone/preview': '预览分支失效页面',
    'GET /janitor/state': '查询自动清理状态',
    'PUT /janitor/config': '更新自动清理配置',
  };

  // Dynamic pattern matches (with :id params)
  const patterns: Array<[RegExp, string]> = [
    [/^GET \/healing\/issues\/[^/]+$/, '查看只读诊断记录'],
    [/^GET \/projects\/[^/]+\/design$/, '查看设计工作区'],
    [/^GET \/projects\/[^/]+\/design\/reviewers$/, '查看可选评审人'],
    [/^GET \/projects\/[^/]+\/design\/artifacts\/[^/]+$/, '读取设计附件'],
    [/^POST \/projects\/[^/]+\/design\/viewed$/, '记录设计已读'],
    [/^POST \/projects\/[^/]+\/design\/packages$/, '发布设计稿件'],
    [/^POST \/projects\/[^/]+\/design\/commands$/, '保存设计操作'],
    [/^POST \/projects\/[^/]+\/design\/handoff\/check$/, '运行设计交接检查'],
    [/^POST \/projects\/[^/]+\/design\/frameworks\/publish$/, '发布设计框架'],
    [/^POST \/projects\/[^/]+\/design\/acceptance\/recheck$/, '独立复验设计'],
    [/^POST \/projects\/[^/]+\/design\/feedback$/, '保存实施反馈'],
    [/^POST \/projects\/[^/]+\/design\/feedback\/attachments$/, '保存实施反馈对照图'],
    [/^POST \/projects\/[^/]+\/design\/shares\/[^/]+\/handoff$/, '交接稿件分享'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)$/, '列出设计草稿'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)$/, '创建设计草稿'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/map-import$/, '导入托管网页'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/merge$/, '合并设计草稿'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/fidelity-check$/, '核对草稿保真度'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/sheets$/, '读取草稿纸张'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/sheets$/, '新增草稿纸张'],
    [/^PUT \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/sheets\/[^/]+$/, '更新草稿纸张'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/sheets\/[^/]+$/, '删除草稿纸张'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/versions$/, '读取草稿版本'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/versions$/, '标记草稿版本'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/versions\/[^/]+\/rollback$/, '回滚草稿版本'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+$/, '读取设计草稿'],
    [/^PUT \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+$/, '更新设计草稿'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+$/, '删除设计草稿'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/frames$/, '写入草稿画面'],
    [/^PUT \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/frames$/, '整页替换画面'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/frames\/[^/]+$/, '删除草稿画面'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/notes$/, '写入草稿便签'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/notes\/[^/]+$/, '删除草稿便签'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/edges\/[^/]+$/, '删除草稿连线'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/frames\/[^/]+\/decide$/, '拍板草稿方案'],
    [/^POST \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/shares$/, '创建草稿分享'],
    [/^DELETE \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/shares\/[^/]+$/, '吊销草稿分享'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/cover$/, '获取草稿封面'],
    [/^GET \/projects\/[^/]+\/design\/(?:boards|drafts)\/[^/]+\/export$/, '导出设计草稿'],
    [/^POST \/projects\/[^/]+\/design\/(?:(?:boards|drafts)-mcp|mcp)$/, '调用草稿 MCP'],
    [/^POST \/design\/mcp$/, '调用草稿 MCP'],
    [/^GET \/public\/design-boards\/[^/]+$/, '访问公开草稿'],
    [/^GET \/projects\/[^/]+\/planning\/changes$/, '读取配置变更'],
    [/^GET \/projects\/[^/]+\/planning\/preview\/[^/]+$/, '核对预览访问'],
    [/^GET \/auth\/preview\/access$/, '查看分支预览访问状态'],
    [/^GET \/auth\/preview\/requests$/, '查看分支预览访问申请'],
    [/^GET \/auth\/preview\/notices$/, '查看预览访问通知'],
    [/^GET \/auth\/design\/notices$/, '查看设计评审通知'],
    [/^GET \/auth\/preview\/approvers\/[^/]+$/, '读取预览审批人'],
    [/^PUT \/auth\/preview\/approvers\/[^/]+$/, '设置预览审批人'],
    [/^POST \/auth\/preview\/access$/, '申请分支预览访问'],
    [/^POST \/auth\/preview\/token$/, '兑换分支预览票据'],
    [/^POST \/auth\/users\/[^/]+\/projects\/[^/]+$/, '批准项目访问'],
    [/^GET \/acceptance\/templates\/[^/]+$/, '读取清单版本'],
    [/^GET \/acceptance\/tasks\/[^/]+$/, '查看验收任务'],
    [/^POST \/acceptance\/tasks\/[^/]+\/claim$/, '领取验收任务'],
    [/^POST \/acceptance\/tasks\/[^/]+\/heartbeat$/, '续期任务领取'],
    [/^POST \/acceptance\/tasks\/[^/]+\/release$/, '释放验收任务'],
    [/^POST \/acceptance\/tasks\/[^/]+\/results\/[^/]+$/, '保存用例结果'],
    [/^POST \/acceptance\/tasks\/[^/]+\/complete$/, '结束验收任务'],
    [/^POST \/acceptance\/tasks\/[^/]+\/cancel$/, '取消验收任务'],
    [/^POST \/acceptance\/tasks\/[^/]+\/report$/, '生成验收报告'],
    [/^POST \/acceptance\/tasks\/[^/]+\/bind-report$/, '关联验收报告'],
    [/^POST \/janitor\/tasks\/data-cases\/[^/]+\/confirm$/, '登记数据处置'],
    [/^GET \/uptime\/incidents\/[^/]+$/, '查看故障通知上下文'],
    [/^GET \/code-reviews\/[^/]+\/usage$/, '查询审查用量'],
    [/^GET \/projects\/[^/]+\/planning$/, '查看工程规划'],
    [/^GET \/projects\/[^/]+\/speed\/endpoint$/, '查看接口慢因'],
    [/^GET \/projects\/[^/]+\/speed\/report$/, '读取提速建议'],
    [/^PUT \/projects\/[^/]+\/speed\/kind$/, '修改接口归类'],
    [/^GET \/projects\/[^/]+\/planning\/capabilities$/, '查看规划权限'],
    [/^GET \/projects\/[^/]+\/planning\/decisions$/, '检索决策'],
    [/^GET \/projects\/[^/]+\/planning\/milestones$/, '查看里程碑'],
    [/^POST \/projects\/[^/]+\/planning\/curate-design$/, '整理设计历史决策'],
    [/^POST \/projects\/[^/]+\/planning\/decision-confirmations$/, '发起决策确认'],
    [/^GET \/projects\/[^/]+\/planning\/decision-confirmations\/[^/]+$/, '查询决策确认结果'],
    [/^POST \/projects\/[^/]+\/planning\/decision-confirmations\/review$/, '核对待确认的决定'],
    [/^POST \/projects\/[^/]+\/planning\/decision-confirmations\/confirm$/, '成员确认决定'],
    [/^GET \/projects\/[^/]+\/planning\/debts$/, '查询债务'],
    [/^GET \/projects\/[^/]+\/planning\/debts\/[^/]+$/, '查看债务详情'],
    [/^GET \/projects\/[^/]+\/planning\/duplicates$/, '查询疑似重复债务'],
    [/^POST \/projects\/[^/]+\/planning\/import-preview$/, '预览债务台账导入'],
    [/^GET \/projects\/[^/]+\/planning\/stats$/, '查看债务演进'],
    [/^GET \/projects\/[^/]+\/planning\/checkup$/, '查看巡检通知'],
    [/^POST \/projects\/[^/]+\/planning\/checkup\/read$/, '标记巡检已读'],
    [/^POST \/projects\/[^/]+\/planning\/commands$/, '提交规划变更'],
    [/^GET \/bootstrap\/([a-z0-9-]+)$/, '获取初始化脚本'],
    [/^GET \/skills\/([a-z0-9-]+)\/download$/, '下载技能包'],
    [/^GET \/uptime\/targets\/(.+)\/history$/, '查看存活时序'],
    [/^POST \/uptime\/targets\/(.+)\/probe$/, '立即探测目标'],
    [/^PUT \/uptime\/targets\/[^/]+\/subscription$/, '调整监控总览订阅'],
    [/^PUT \/uptime\/monitors\/[^/]+$/, '修改自定义监控'],
    [/^DELETE \/uptime\/monitors\/[^/]+$/, '删除自定义监控'],
    [/^POST \/cds-system\/alarm-channels\/[^/]+\/drill$/, '演练通知通道'],
    [/^PUT \/cds-system\/alarm-channels\/[^/]+$/, '修改通知通道'],
    [/^DELETE \/cds-system\/alarm-channels\/[^/]+$/, '删除通知通道'],
    // 站内信：read-all 是静态路径（上面 staticMap 已覆盖），这里只需 :id 那条。
    // segment-safe `[^/]+`，别用贪婪 `(.+)`（PR #522 的教训：会跨 `/` 截胡）。
    [/^POST \/notices\/[^/]+\/dismiss$/, '忽略站内信'],
    // 定时任务：staticMap 的 `:id` 条目只够 auditApiLabels 比对 express 路由原样，
    // 真实调用带的是具体 id，必须靠 pattern 才有 label。segment-safe `[^/]+`。
    [/^POST \/scheduled-jobs\/[^/]+\/run$/, '立即执行任务'],
    [/^POST \/scheduled-jobs\/[^/]+\/recover$/, '核实任务产物'],
    [/^PATCH \/scheduled-jobs\/[^/]+$/, '更新定时任务'],
    [/^DELETE \/scheduled-jobs\/[^/]+$/, '删除定时任务'],
    [/^GET \/deployment-runs\/(.+)\/diagnosis\/stream$/, '流式解释部署诊断'],
    [/^GET \/deployment-runs\/(.+)\/diagnosis$/, '查看结构化部署诊断'],
    [/^GET \/deployment-runs\/(.+)\/stream$/, '订阅部署运行'],
    [/^GET \/deployment-runs\/(.+)$/, '查看部署运行'],
    [/^GET \/deployment-versions\/(.+)$/, '查看部署版本'],
    [/^POST \/deployment-versions\/(.+)\/deploy$/, '部署指定版本'],
    // 发布控制面：staticMap 里的 `:id` 条目只够 auditApiLabels（它拿 express 路由
    // 原样比对）；真实调用带的是具体 id，必须靠这里的 pattern 才有 label，否则
    // Activity Monitor 上整条发布链路都是裸 URL。一律用 segment-safe `[^/]+`
    // （PR #522 的教训：贪婪 `(.+)` 会跨 `/` 把子路径截胡），子路径排在裸 id 之前。
    [/^GET \/releases\/batches\/[^/]+$/, '查看发布批次'],
    [/^POST \/releases\/batches\/[^/]+\/preflight$/, '批次发布预检'],
    [/^POST \/releases\/batches\/[^/]+\/start$/, '执行发布批次'],
    [/^POST \/releases\/batches\/[^/]+\/cancel$/, '取消发布批次'],
    [/^POST \/releases\/batches\/[^/]+\/refresh$/, '核对批次版本'],
    [/^POST \/releases\/batches\/[^/]+\/targets\/[^/]+\/retry$/, '重试失败目标'],
    [/^POST \/releases\/batches\/[^/]+\/targets\/[^/]+\/rollback$/, '恢复目标原版'],
    [/^POST \/releases\/runs\/[^/]+\/rollback$/, '回滚发布记录'],
    [/^POST \/releases\/runs\/[^/]+\/retry$/, '重试发布记录'],
    [/^POST \/releases\/runs\/[^/]+\/cancel$/, '取消进行中发布'],
    [/^GET \/releases\/runs\/[^/]+\/stream$/, '订阅发布日志流'],
    [/^GET \/releases\/runs\/[^/]+$/, '查看发布记录'],
    [/^GET \/releases\/runs\/[^/]+\/logs$/, '查看完整发布输出'],
    [/^GET \/releases\/targets\/[^/]+\/preview$/, '对比上线差异'],
    [/^POST \/releases\/orders\/[^/]+\/approve$/, '批准发布单环境'],
    [/^POST \/releases\/orders\/[^/]+\/reject$/, '驳回发布单环境'],
    [/^POST \/releases\/orders\/[^/]+\/cancel$/, '取消发布单'],
    [/^POST \/releases\/orders\/[^/]+\/items\/[^/]+\/retry$/, '重发单个环境'],
    [/^POST \/releases\/environments\/[^/]+\/rollback$/, '回滚环境版本'],
    [/^POST \/releases\/environments\/[^/]+\/index-recheck$/, '重新检查环境'],
    [/^GET \/releases\/authorizations\/[^/]+$/, '查看单笔发布审批'],
    [/^POST \/releases\/targets\/[^/]+\/archive$/, '归档发布目标并保留审计证据'],
    [/^GET \/releases\/targets\/[^/]+\/changes$/, '查看发布目标变更历史'],
    [/^GET \/releases\/targets\/[^/]+\/remote-state$/, '查看远端发布现场'],
    [/^POST \/releases\/targets\/[^/]+\/reclaim$/, '回收远端发布产物'],
    [/^PATCH \/releases\/targets\/[^/]+$/, '更新发布目标'],
    [/^DELETE \/releases\/targets\/[^/]+$/, '删除发布目标'],
    [/^POST \/releases\/branches\/[^/]+\/preflight$/, '执行发布前检查'],
    [/^POST \/releases\/branches\/[^/]+\/runs$/, '启动分支发布'],
    [/^POST \/releases\/projects\/[^/]+\/discover$/, '检测项目可用发布策略'],
    [/^POST \/branches\/(.+)\/rollback$/, '回滚分支版本'],
    [/^GET \/branches\/(.+)\/replica-sets$/, '查看复制集'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/members\/(.+)\/promote$/, '提升复制集成员'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/probe$/, '探测复制集分流'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/isolation-audit$/, '隔离审计'],
    [/^GET \/branches\/(.+)\/replica-plans$/, '查执行计划'],
    [/^POST \/branches\/(.+)\/replica-plans$/, '保存执行计划'],
    [/^PATCH \/branches\/(.+)\/replica-plans\/(.+)$/, '调整执行顺序'],
    [/^POST \/branches\/(.+)\/replica-plans\/(.+)\/steps\/(.+)\/skip$/, '跳过计划步骤'],
    [/^POST \/branches\/(.+)\/replica-plans\/(.+)\/cancel$/, '取消执行计划'],
    // 复制集压测（2026-07-27）。cancel 必须排在单段 runId 之前，否则会被后者吞掉；
    // regex 本身用 [^/]+ 保持 segment-safe，不依赖数组顺序也不会误命中。
    [/^POST \/branches\/[^/]+\/replica-loadtests\/[^/]+\/cancel$/, '取消压测'],
    [/^GET \/branches\/[^/]+\/replica-loadtests\/[^/]+$/, '查看压测报告'],
    [/^POST \/branches\/[^/]+\/replica-loadtests$/, '发起压测'],
    [/^GET \/branches\/[^/]+\/replica-loadtests$/, '列出压测记录'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/isolate$/, '复制隔离数据库'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/revert-db$/, '回切主库'],
    [/^POST \/branches\/(.+)\/db-guard$/, '启动数据库保护罩'],
    [/^GET \/branches\/(.+)\/db-guard\/(.+)$/, '查询保护罩进度'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)\/members$/, '添加复制集成员'],
    [/^PATCH \/branches\/(.+)\/replica-sets\/(.+)\/members\/(.+)$/, '调整复制集成员'],
    [/^DELETE \/branches\/(.+)\/replica-sets\/(.+)\/members\/(.+)$/, '下线复制集成员'],
    [/^POST \/branches\/(.+)\/replica-sets\/(.+)$/, '启用复制集'],
    [/^DELETE \/branches\/(.+)\/replica-sets\/(.+)$/, '解散复制集'],
    [/^DELETE \/branches\/(.+)\/replica-db-snapshots\/(.+)$/, '删除隔离库快照'],
    [/^GET \/projects\/(.+)\/delivery$/, '查看项目交付模式'],
    [/^PUT \/projects\/(.+)\/delivery$/, '更新项目交付模式'],
    [/^POST \/projects\/(.+)\/managed-plan$/, '生成托管部署计划'],
    [/^PATCH \/auth\/users\/(.+)$/, '更新用户'],
    [/^(GET|PUT) \/auth\/users\/[^/]+\/projects$/, '管理用户项目授权'],
    [/^GET \/cds-system\/operator\/requests\/(.+)$/, '查询运维审批请求'],
    [/^POST \/cds-system\/operator\/requests\/(.+)\/approve$/, '批准运维操作'],
    [/^POST \/cds-system\/operator\/grants\/[^/]+\/revoke$/, '撤销运维操作授权'],
    [/^POST \/cds-system\/operator\/requests\/(.+)\/reject$/, '拒绝运维操作'],
    [/^GET \/reports\/(.+)\/raw$/, '查看验收报告内容'],
    [/^GET \/reports\/(.+)\/download$/, '下载验收报告压缩包'],
    [/^POST \/reports\/(.+)\/share$/, '生成报告分享链接'],
    [/^DELETE \/reports\/(.+)\/share$/, '撤销报告分享链接'],
    [/^POST \/reports\/(.+)\/push-to-pr$/, '验收回写 PR'],
    [/^POST \/peer-sync\/resources\/(.+)\/signature$/, 'peer-sync 指纹查询'],
    [/^POST \/peer-sync\/resources\/(.+)\/export$/, 'peer-sync 导出报告'],
    [/^POST \/peer-sync\/resources\/(.+)\/apply$/, 'peer-sync 写入(忽略)'],
    [/^DELETE \/peer-sync\/admin\/nodes\/(.+)$/, '撤销 peer-sync 节点'],
    [/^GET \/reports\/assets\/(.+)$/, '获取报告图片资源'],
    [/^GET \/reports\/(.+)$/, '查看验收报告'],
    [/^PATCH \/reports\/(.+)$/, '更新验收报告'],
    [/^DELETE \/reports\/(.+)$/, '删除验收报告'],
    [/^PATCH \/report-folders\/(.+)$/, '重命名报告文件夹'],
    [/^DELETE \/report-folders\/(.+)$/, '删除报告文件夹'],
    [/^GET \/config-snapshots\/(.+)$/, '查看配置快照详情'],
    [/^POST \/config-snapshots\/(.+)\/rollback$/, '回滚到配置快照'],
    [/^DELETE \/config-snapshots\/(.+)$/, '删除配置快照'],
    [/^POST \/destructive-ops\/(.+)\/undo$/, '撤销破坏性操作'],
    // shared 基础设施服务远程主机（系统级）
    [/^GET \/cds-system\/remote-hosts\/(.+)\/instance$/, '查询主机实例'],
    [/^GET \/cds-system\/remote-hosts\/(.+)\/deployments$/, '列出主机部署'],
    [/^POST \/cds-system\/remote-hosts\/(.+)\/test$/, '测试远程主机连接'],
    [/^POST \/cds-system\/remote-hosts\/(.+)\/deploy-sidecar$/, '部署 Sidecar'],
    [/^GET \/cds-system\/remote-hosts\/(.+)$/, '查看远程主机详情'],
    [/^PATCH \/cds-system\/remote-hosts\/(.+)$/, '更新远程主机'],
    [/^DELETE \/cds-system\/remote-hosts\/(.+)$/, '删除远程主机'],
    [/^GET \/service-deployments\/(.+)\/stream$/, '订阅部署日志流'],
    [/^GET \/service-deployments\/(.+)$/, '查看部署详情'],
    // shared-service Project 实例发现（spec.cds.map-pairing-protocol §3.2）
    [/^GET \/projects\/(.+)\/instances$/, '列出项目实例'],
    // 项目迁移(配置复刻 + 数据迁移扫描，2026-06-23)
    [/^GET \/projects\/(.+)\/migration\/peers$/, '列出迁移目标'],
    [/^POST \/projects\/(.+)\/migration\/peers$/, '新增迁移目标'],
    [/^POST \/projects\/(.+)\/migration\/peers\/(.+)\/verify$/, '测试迁移目标连接'],
    [/^DELETE \/projects\/(.+)\/migration\/peers\/(.+)$/, '删除迁移目标'],
    [/^GET \/projects\/(.+)\/migration\/config-preview$/, '预览可复刻配置'],
    [/^POST \/projects\/(.+)\/migration\/replicate-config$/, '推送配置到目标 CDS'],
    [/^POST \/projects\/(.+)\/migration\/data-plan$/, '扫描数据迁移计划'],
    [/^GET \/projects\/([^/]+)\/migration\/fingerprint$/, '核对项目指纹'],
    [/^GET \/projects\/([^/]+)\/migration\/standby$/, '读取分支同步策略'],
    [/^PUT \/projects\/([^/]+)\/migration\/standby$/, '保存分支同步策略'],
    [/^POST \/projects\/([^/]+)\/migration\/standby\/audit$/, '核对备用项目'],
    [/^POST \/projects\/([^/]+)\/migration\/standby\/reconcile$/, '同步项目分支'],
    [/^GET \/projects\/([^/]+)\/migration\/standby-health$/, '读取备用项目状态'],
    // CDS 配对连接 :id 路径
    [/^POST \/cds-system\/connections\/(.+)\/revoke$/, '撤销配对连接'],
    [/^GET \/cds-system\/connections\/(.+)$/, '查看配对连接'],
    [/^DELETE \/cds-system\/connections\/(.+)$/, '删除配对连接'],
    [/^DELETE \/branches\/(.+)$/, '删除分支'],
    [/^PATCH \/branches\/(.+)$/, '更新分支信息'],
    [/^POST \/branches\/(.+)\/pull$/, '拉取分支代码'],
    [/^POST \/branches\/(.+)\/deploy\/(.+)$/, '部署单服务'],
    [/^POST \/branches\/(.+)\/deploy$/, '全量部署'],
    [/^POST \/branches\/(.+)\/prebuilt-image\/claim$/, '认领预构建镜像'],
    [/^POST \/branches\/(.+)\/database-init\/run$/, '执行数据库初始化命令'],
    [/^POST \/branches\/(.+)\/stop$/, '停止分支服务'],
    [/^POST \/projects\/[^/]+\/branches\/lifecycle-cleanup$/, '归档清理分支'],
    [/^POST \/projects\/[^/]+\/branches\/[^/]+\/restore-archive$/, '恢复归档分支'],
    [/^POST \/branches\/(.+)\/restart$/, '重新启动分支'],
    [/^GET \/branches\/(.+)\/activity-logs$/, '查看分支系统日志'],
    [/^POST \/branches\/(.+)\/set-default$/, '设为默认分支'],
    [/^POST \/branches\/(.+)\/reset$/, '重置分支状态'],
    [/^GET \/branches\/(.+)\/logs$/, '查看操作日志'],
    [/^POST \/branches\/(.+)\/container-logs$/, '查看容器日志'],
    [/^POST \/branches\/(.+)\/container-env$/, '查看容器环境变量'],
    [/^POST \/branches\/(.+)\/container-exec$/, '容器内执行命令'],
    [/^GET \/branches\/(.+)\/extra-services$/, '查看分支额外服务'],
    [/^PUT \/branches\/(.+)\/extra-services$/, '设置分支额外服务'],
    [/^GET \/branches\/(.+)\/service-isolation$/, '查看分支隔离'],
    [/^PUT \/branches\/(.+)\/service-isolation$/, '设置分支隔离'],
    [/^GET \/branches\/(.+)\/git-log$/, '查看 Git 提交历史'],
    [/^PUT \/env\/(.+)$/, '设置环境变量'],
    [/^DELETE \/env\/(.+)$/, '删除环境变量'],
    [/^PUT \/routing-rules\/(.+)$/, '更新路由规则'],
    [/^DELETE \/routing-rules\/(.+)$/, '删除路由规则'],
    [/^PUT \/build-profiles\/(.+)$/, '更新构建配置'],
    [/^DELETE \/build-profiles\/(.+)$/, '删除构建配置'],
    [/^PUT \/build-profiles\/(.+)\/deploy-mode$/, '切换部署模式'],
    [/^POST \/build-profiles\/(.+)\/hot-reload$/, '切换热更新'],
    [/^POST \/branches\/(.+)\/force-rebuild\/(.+)$/, '强制干净重建'],
    [/^POST \/branches\/(.+)\/verify-runtime\/(.+)$/, '运行时字节码核验'],
    [/^POST \/infra\/(.+)\/start$/, '启动基础设施'],
    [/^POST \/infra\/(.+)\/stop$/, '停止基础设施'],
    [/^POST \/infra\/(.+)\/restart$/, '重启基础设施'],
    [/^GET \/infra\/(.+)\/logs$/, '查看基础设施日志'],
    [/^GET \/infra\/(.+)\/health$/, '基础设施健康检查'],
    [/^PUT \/infra\/(.+)$/, '更新基础设施'],
    [/^DELETE \/infra\/(.+)$/, '删除基础设施'],
    [/^GET \/infra\/(.+)\/backup$/, '下载数据库备份'],
    [/^POST \/infra\/(.+)\/restore$/, '恢复数据库'],
    [/^GET \/infra\/(.+)\/backup-history$/, '查看备份历史'],
    [/^GET \/projects\/[^/]+\/infra\/[^/]+\/credential-rotation$/, '查看共享凭据轮换'],
    [/^POST \/projects\/[^/]+\/infra\/[^/]+\/credential-rotation$/, '执行共享凭据轮换'],
    [/^GET \/projects\/[^/]+\/backup-health$/, '查看周期备份'],
    [/^POST \/infra\/(.+)\/query$/, '查询数据库'],
    [/^POST \/identity\/connections\/[^/]+\/self-confirm$/, '确认本人设备'],
    [/^POST \/me\/devices\/[^/]+\/revoke$/, '断开本人设备'],
    [/^POST \/identity-connections\/[^/]+\/cancel$/, '取消设备接入'],
    [/^GET \/hosted-sso\/google\/settings\/[^/]+\/[^/]+$/, '读取 Google 登录配置'],
    [/^PUT \/hosted-sso\/google\/settings\/[^/]+\/[^/]+$/, '保存 Google 登录配置'],
    [/^PUT \/hosted-sso\/sites\/[^/]+$/, '保存站点授权'],
    [/^PUT \/hosted-sso\/projects\/[^/]+$/, '保存项目授权'],
    [/^(GET|POST) \/hosted-sso\/interaction\/[^/]+$/, '验证应用登录'],
    [/^GET \/infra\/(.+)\/lifecycle-events$/, '查基础设施生命周期'],
    [/^GET \/infra\/(.+)\/schema$/, '查看数据库结构'],
    [/^POST \/infra\/(.+)\/init-sql$/, '执行初始化 SQL'],
    [/^POST \/branches\/(.+)\/resources\/(.+)\/data\/init-sql$/, '执行分支资源初始化 SQL'],
    [/^DELETE \/ai\/sessions\/(.+)$/, '撤销 AI 会话'],
    [/^POST \/ai\/approve\/(.+)$/, '批准 AI 连接'],
    [/^POST \/ai\/reject\/(.+)$/, '拒绝 AI 连接'],
    [/^GET \/ai\/request-status\/(.+)$/, '查询 AI 配对状态'],
    [/^GET \/bridge\/state\/(.+)$/, '读取页面状态'],
    [/^POST \/bridge\/command\/(.+)$/, 'AI 操作页面'],
    [/^GET \/bridge\/check\/(.+)$/, '检查 Bridge 连接'],
    [/^GET \/bridge\/navigate-requests\/(.+)$/, '查看导航请求'],
    [/^POST \/bridge\/navigate-requests\/(.+)\/dismiss$/, '忽略导航请求'],
    [/^GET \/bridge\/handshake-requests\/(.+)$/, '查看 Bridge 握手请求'],
    [/^POST \/bridge\/handshake-requests\/(.+)\/approve$/, '批准 Bridge 握手'],
    [/^POST \/bridge\/handshake-requests\/(.+)\/reject$/, '拒绝 Bridge 握手'],
    [/^GET \/bridge\/handshake-status\/(.+)$/, '查询 Bridge 握手状态'],
    // 项目 (CRUD)
    [/^PUT \/projects\/(.+)\/paused$/, '暂停/恢复项目'],
    [/^GET \/projects\/(.+)\/scope-options$/, '读构建范围候选'],
    [/^POST \/projects\/(.+)\/scope-options\/apply$/, '采纳构建范围建议'],
    [/^GET \/projects\/(.+)\/agent-keys$/, '列出项目 Agent Keys'],
    [/^GET \/projects\/[^/]+\/registry-credentials\/audit$/, '查询项目镜像读取记录'],
    [/^GET \/projects\/[^/]+\/registry-credentials$/, '列出项目镜像凭据'],
    [/^PUT \/projects\/[^/]+\/registry-credentials$/, '保存项目镜像凭据'],
    [/^DELETE \/projects\/[^/]+\/registry-credentials$/, '删除项目镜像凭据'],
    [/^POST \/projects\/[^/]+\/registry-credentials\/check$/, '验证项目镜像读取权限'],
    [/^POST \/projects\/(.+)\/agent-keys$/, '创建项目 Agent Key'],
    [/^GET \/projects\/(.+)\/agent-keys\/(.+)\/activity$/, '查看 Agent Key 读写'],
    [/^DELETE \/projects\/(.+)\/agent-keys\/(.+)$/, '删除项目 Agent Key'],
    // 项目级 Agent 会话
    [/^GET \/projects\/[^/]+\/agent-requests$/, '列出 Agent 请求'],
    [/^GET \/projects\/[^/]+\/agent-runtime-providers$/, '查询工作区能力'],
    [/^POST \/projects\/[^/]+\/agent-runtime-version$/, '切换工作区版本'],
    [/^GET \/projects\/[^/]+\/agent-sessions\/[^/]+\/stream$/, '订阅 Agent 会话事件流'],
    [/^GET \/projects\/[^/]+\/agent-sessions\/[^/]+\/logs$/, '查看 Agent 会话日志'],
    [/^POST \/projects\/[^/]+\/agent-sessions\/[^/]+\/stop$/, '停止 Agent 会话'],
    [/^POST \/projects\/[^/]+\/agent-sessions\/[^/]+\/messages$/, '发送 Agent 会话消息'],
    [/^GET \/projects\/[^/]+\/agent-sessions\/[^/]+$/, '查看 Agent 会话详情'],
    [/^POST \/projects\/[^/]+\/agent-sessions$/, '创建项目 Agent 会话'],
    [/^POST \/projects\/(.+)\/github\/link$/, '关联 GitHub 仓库'],
    [/^DELETE \/projects\/(.+)\/github\/link$/, '解除 GitHub 关联'],
    [/^POST \/projects\/(.+)\/clone$/, '克隆代码'],
    [/^GET \/projects\/(.+)\/detect-preview$/, '预览栈检测'],
    [/^POST \/projects\/(.+)\/detect-apply$/, '应用栈检测'],
    [/^GET \/projects\/(.+)\/storage$/, '获取项目存储'],
    // Agent 角色：staticMap 里的 `:id` 条目只够 auditApiLabels 拿 express 路由原样比对，
    // 真实请求带的是具体 id，会一路落到下面的 `^GET|PUT /projects/(.+)$` 被吞成
    // 「查询项目 / 更新项目」。必须在通配条目之前给出 segment-safe pattern。
    [/^GET \/projects\/[^/]+\/agent-profile$/, '获取项目 Agent 角色'],
    [/^PUT \/projects\/[^/]+\/agent-profile$/, '更新项目 Agent 角色'],
    [/^GET \/projects\/[^/]+\/db-isolation$/, '查看数据库隔离'],
    [/^PUT \/projects\/[^/]+\/db-isolation$/, '设置数据库隔离'],
    [/^GET \/branches\/[^/]+\/db-probe$/, '实测数据库连接'],
    [/^GET \/branches\/[^/]+\/index-plan$/, '检查待建索引'],
    [/^POST \/branches\/[^/]+\/index-plan\/apply$/, '确认建索引'],
    [/^GET \/index-apply-jobs\/[^/]+$/, '查看建索引进度'],
    [/^GET \/branches\/[^/]+\/index-apply-audits$/, '建索引记录'],
    [/^GET \/projects\/[^/]+\/index-plan-summaries$/, '待建索引摘要'],
    [/^GET \/projects\/[^/]+\/db-ledger$/, '查看数据台账'],
    [/^POST \/projects\/[^/]+\/db-ledger\/scan$/, '扫描补录派生库'],
    [/^POST \/projects\/[^/]+\/db-ledger\/[^/]+\/backup$/, '备份派生库'],
    [/^POST \/projects\/[^/]+\/db-ledger\/[^/]+\/backups\/[^/]+\/verify$/, '演练验证备份'],
    [/^DELETE \/projects\/[^/]+\/db-ledger\/[^/]+$/, '丢弃派生库'],
    [/^GET \/branches\/[^/]+\/db-ledger$/, '查看分支派生库'],
    [/^POST \/branches\/[^/]+\/db-init\/[^/]+$/, '克隆分支独立库'],
    [/^GET \/projects\/[^/]+\/db-ledger\/[^/]+\/write-back\/preview$/, '预览回写'],
    [/^POST \/projects\/[^/]+\/db-ledger\/[^/]+\/write-back$/, '回写派生库'],
    [/^POST \/projects\/[^/]+\/db-ledger\/[^/]+\/write-backs\/[^/]+\/rollback$/, '回退回写'],
    [/^GET \/projects\/[^/]+\/identity-history$/, '查看设置记录'],
    [/^GET \/projects\/(.+)$/, '查询项目'],
    [/^PUT \/projects\/(.+)$/, '更新项目'],
    [/^DELETE \/projects\/(.+)$/, '删除项目'],
    // 待导入项目
    [/^GET \/pending-imports\/(.+)$/, '查询待导入项目'],
    [/^POST \/pending-imports\/(.+)\/approve$/, '批准导入'],
    [/^POST \/pending-imports\/(.+)\/reject$/, '拒绝导入'],
    [/^GET \/projects\/[^/]+\/access-status$/, '核对原项目访问恢复状态'],
    [/^POST \/projects\/[^/]+\/task-access-requests$/, '申请单项任务授权'],
    [/^GET \/projects\/[^/]+\/task-access-requests\/[^/]+$/, '核对任务授权'],
    [/^POST \/projects\/[^/]+\/task-access-requests\/[^/]+\/finish$/, '结束任务授权'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/sqlserver-sample$/, '按授权查看预览表样本'],
    [/^POST \/projects\/[^/]+\/draft-access-requests$/, '申请草稿授权'],
    [/^GET \/projects\/[^/]+\/draft-access-requests\/[^/]+$/, '核对草稿授权'],
    [/^POST \/projects\/[^/]+\/draft-access-requests\/[^/]+\/finish$/, '结束草稿授权'],
    [/^POST \/access-requests\/[^/]+\/revoke$/, '收回任务授权'],
    [/^POST \/projects\/[^/]+\/access-requests$/, '发起授权申请'],
    [/^GET \/projects\/[^/]+\/access-requests\/[^/]+$/, '轮询授权结果'],
    [/^POST \/bootstrap-access-requests$/, '发起新项目接入申请'],
    [/^GET \/bootstrap-access-requests\/[^/]+$/, '轮询新项目接入结果'],
    [/^POST \/access-requests\/[^/]+\/approve$/, '批准授权申请'],
    [/^POST \/access-requests\/[^/]+\/reject$/, '拒绝授权申请'],
    // 项目虚拟 cds-compose.yml
    [/^GET \/projects\/(.+)\/compose\.yml$/, '下载项目配置'],
    [/^GET \/projects\/(.+)\/compose$/, '获取项目配置'],
    [/^PUT \/projects\/(.+)\/compose$/, '保存项目配置'],
    [/^POST \/projects\/(.+)\/compose-drift-scan$/, '巡检配置漂移'],
    // 项目基础设施重新同步
    [/^GET \/projects\/(.+)\/infra\/resync\/sources$/, '列出同步配置来源'],
    [/^POST \/projects\/(.+)\/infra\/resync\/preview$/, '预览基础设施同步'],
    [/^POST \/projects\/(.+)\/infra\/resync\/execute$/, '执行基础设施同步'],
    [/^POST \/projects\/(.+)\/infra-presets$/, '应用基建预设'],
    // 分支扩展
    [/^GET \/branches\/stream$/, '订阅分支状态流'],
    [/^POST \/branches\/(.+)\/checkout\/(.+)$/, '检出 Commit'],
    [/^POST \/branches\/(.+)\/preview-port$/, '设置预览端口'],
    [/^POST \/branches\/(.+)\/unpin$/, '取消分支置顶'],
    [/^POST \/branches\/(.+)\/smoke$/, '分支冒烟测试'],
    [/^GET \/branches\/(.+)\/subdomain-aliases$/, '列出分支域名别名'],
    [/^PUT \/branches\/(.+)\/subdomain-aliases$/, '设置分支域名别名'],
    [/^GET \/branches\/(.+)\/web-entry-config$/, '扫描分支入口配置'],
    [/^PUT \/branches\/(.+)\/web-entry-config$/, '保存分支入口配置'],
    [/^GET \/branches\/(.+)\/custom-domains$/, '列出分支完整自定义域名'],
    [/^PUT \/branches\/(.+)\/custom-domains$/, '设置分支完整自定义域名'],
    [/^GET \/branches\/(.+)\/profile-overrides$/, '获取构建覆写'],
    [/^PUT \/branches\/(.+)\/profile-overrides\/(.+)$/, '更新构建覆写'],
    [/^DELETE \/branches\/(.+)\/profile-overrides\/(.+)$/, '删除构建覆写'],
    [/^GET \/branches\/(.+)\/container-logs-stream\/(.+)$/, '流式查看容器日志'],
    // F9 (2026-05-02): 单分支详情。
    // Codex review fix(PR #522)— 用 `[^/]+` 而非 `(.+)`,regex 本身就 segment-safe,
    // 不会贪婪吞掉子路径(如 /logs / /git-log)。即使未来 sub-route patterns 顺序错位,
    // 也不会被本 pattern 误命中 → "查看分支详情" 标签只在真单段 id 时使用。
    [/^GET \/branches\/[^/]+$/, '查看分支详情'],
    [/^GET \/branches\/[^/]+\/effective-env$/, '查看生效环境变量'],
    [/^GET \/branches\/[^/]+\/effective-env\/reveal$/, '查看密钥明文'],
    [/^GET \/branches\/[^/]+\/effective-config$/, '查分支生效配置'],
    [/^POST \/branches\/[^/]+\/copy-config-from\/[^/]+$/, '拉取来源分支配置'],
    [/^GET \/branches\/[^/]+\/metrics$/, '查看分支指标'],
    // 注意上一条用 $ 收尾，接不住 /metrics/series —— 少了这行，Activity Monitor
    // 上只会显示一串裸 URL，启动时 auditApiLabels 也会打 [api-label] warning。
    [/^GET \/branches\/[^/]+\/metrics\/series$/, '查看指标历史'],
    [/^GET \/branches\/[^/]+\/failure-diagnosis$/, '诊断失败原因'],
    // 构建 Profile 扩展
    [/^PUT \/build-profiles\/(.+)\/deploy-mode$/, '切换部署模式'],
    // 调度器操作
    [/^POST \/scheduler\/pin\/(.+)$/, '固定节点'],
    [/^POST \/scheduler\/unpin\/(.+)$/, '取消固定节点'],
    [/^POST \/scheduler\/cool\/(.+)$/, '冷却节点'],
    [/^GET \/executors\/(.+)$/, '查看执行器详情'],
    [/^DELETE \/executors\/(.+)$/, '移除执行器'],
    [/^POST \/executors\/(.+)\/heartbeat$/, '执行器心跳'],
    [/^POST \/executors\/(.+)\/drain$/, '排空执行器'],
    [/^POST \/executors\/dispatch\/(.+)$/, '调度分支执行器'],
    // 全局 Agent Key
    [/^DELETE \/global-agent-keys\/(.+)$/, '删除全局 Agent Key'],
    // 数据迁移
    [/^GET \/data-migrations\/(.+)\/log$/, '查看迁移日志'],
    [/^PUT \/data-migrations\/(.+)$/, '更新数据迁移'],
    [/^POST \/data-migrations\/(.+)\/execute$/, '执行数据迁移'],
    [/^DELETE \/data-migrations\/(.+)$/, '删除数据迁移'],
    [/^PUT \/data-migrations\/peers\/(.+)$/, '更新迁移伙伴'],
    [/^DELETE \/data-migrations\/peers\/(.+)$/, '删除迁移伙伴'],
    [/^POST \/data-migrations\/peers\/(.+)\/list-databases$/, '列出伙伴数据库'],
    [/^POST \/data-migrations\/peers\/(.+)\/list-collections$/, '列出伙伴集合'],
    [/^POST \/data-migrations\/peers\/(.+)\/test$/, '测试伙伴连接'],
    // 握手
    [/^POST \/handshake-requests\/(.+)\/approve$/, '批准握手请求'],
    [/^POST \/handshake-requests\/(.+)\/reject$/, '拒绝握手请求'],
    [/^POST \/navigate-requests\/(.+)\/dismiss$/, '忽略导航请求'],
    // GitHub
    [/^GET \/github\/installations\/(.+)\/repos$/, '列出安装下的仓库'],
    // 包管理器探测
    [/^GET \/detect-pm\/(.+)$/, '探测包管理器'],
    // 工作空间
    [/^GET \/workspaces\/(.+)\/members$/, '列出工作空间成员'],
    [/^POST \/workspaces\/(.+)\/members$/, '添加工作空间成员'],
    [/^PATCH \/workspaces\/(.+)\/members\/(.+)$/, '更新成员角色'],
    [/^DELETE \/workspaces\/(.+)\/members\/(.+)$/, '移除工作空间成员'],
    [/^GET \/workspaces\/(.+)\/invites$/, '列出工作空间邀请'],
    [/^POST \/workspaces\/(.+)\/invites$/, '创建工作空间邀请'],
    [/^DELETE \/workspaces\/(.+)\/invites\/(.+)$/, '撤销工作空间邀请'],
    [/^GET \/workspaces\/(.+)$/, '查询工作空间'],
    [/^POST \/projects\/[^/]+\/files$/, '写入项目文件'],
    [/^POST \/identity\/user-credentials\/[^/]+\/revoke$/, '撤销用户凭据'],
    [/^POST \/identity\/principals\/[^/]+\/status$/, '变更身份主体状态'],
    [/^POST \/identity\/grants\/[^/]+\/revoke$/, '撤销访问授权'],
    [/^GET \/bootstrap\/[^/]+$/, '获取接入初始化脚本'],
    [/^GET \/skills\/[^/]+\/download$/, '下载技能包'],
    [/^DELETE \/bootstrap-access-requests\/[^/]+$/, '删除接入申请'],
    [/^POST \/projects\/[^/]+\/runtime-capacity\/reconcile$/, '核对项目运行容量'],
    [/^POST \/projects\/[^/]+\/agent-sessions\/[^/]+\/tool-approvals\/[^/]+$/, '处理智能体工具审批'],
    [/^GET \/code-reviews\/[^/]+$/, '查看代码评审详情'],
    [/^GET \/code-reviews\/[^/]+\/audit$/, '查看代码评审审计记录'],
    [/^POST \/code-reviews\/[^/]+\/cancel$/, '取消代码评审'],
    [/^POST \/code-reviews\/[^/]+\/retry$/, '重试代码评审'],
    [/^POST \/code-reviews\/[^/]+\/delivery\/retry$/, '重试投递代码评审结果'],
    [/^GET \/code-reviews\/[^/]+\/report$/, '查看代码评审报告'],
    [/^GET \/code-reviews\/[^/]+\/report\/download$/, '下载代码评审报告'],
    [/^GET \/branches\/[^/]+\/resources$/, '列出分支资源'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/database-passes$/, '列出分支数据库通行证'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/database-passes$/, '申请分支数据库通行证'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/sqlserver-read$/, '只读查表'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/sqlserver-schema$/, '核验预览库结构与迁移历史'],
    [/^GET \/bug-reports\/[^/]+\/attachments\/[^/]+$/, '查看缺陷截图'],
    [/^GET \/projects\/[^/]+\/activity\/[^/]+$/, '查看项目运行与验收'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/database-passes\/[^/]+\/activate$/, '激活分支数据库通行证'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/database-passes\/[^/]+\/credentials$/, '读取分支数据库通行凭据'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/external-access$/, '查看分支资源外部访问设置'],
    [/^PUT \/branches\/[^/]+\/resources\/[^/]+\/external-access$/, '更新分支资源外部访问设置'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/connection-string$/, '读取分支资源连接串'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/audit$/, '查看分支资源审计记录'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/permissions$/, '查看分支资源权限'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/metrics$/, '获取分支资源指标'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/tables$/, '列出分支数据库表'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/workbench-capability$/, '查看分支资源工作台能力'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/schema$/, '读取分支数据库表结构'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/preview$/, '预览分支数据库数据'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/query$/, '查询分支数据库'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/query-write$/, '执行分支数据库写入'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/redis\/keys$/, '列出分支 Redis 键'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/redis\/key$/, '获取分支 Redis 键值'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/redis\/memory$/, '查看分支 Redis 内存占用'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/databases$/, '列出分支 MongoDB 数据库'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/collections$/, '列出分支 MongoDB 集合'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/memory$/, '读取 MongoDB 实例内存'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/documents$/, '读取分支 MongoDB 文档'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/command$/, '执行分支 MongoDB 命令'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/query$/, '查询分支 MongoDB'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/data\/mongo\/write$/, '写入分支 MongoDB'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/backups$/, '列出分支资源备份'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/backups$/, '创建分支资源备份'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/restore-backup$/, '恢复分支资源备份'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/clear-data$/, '清空分支资源数据'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/inject-connection$/, '注入分支资源连接'],
    [/^GET \/branches\/[^/]+\/resources\/[^/]+\/clone-tasks$/, '列出分支资源克隆任务'],
    [/^POST \/branches\/[^/]+\/resources\/[^/]+\/clone-tasks$/, '创建分支资源克隆任务'],
    [/^POST \/branches\/[^/]+\/recover-runtime$/, '恢复分支运行环境'],
    [/^GET \/branches\/[^/]+\/preview-address$/, '查看分支预览地址'],
    [/^GET \/branches\/[^/]+\/preview-address\/audit$/, '查看预览地址变更记录'],
    [/^POST \/branches\/[^/]+\/preview-address\/preview$/, '预演分支预览地址变更'],
    [/^POST \/branches\/[^/]+\/preview-address\/open-preview$/, '打开分支预览'],
    [/^PUT \/branches\/[^/]+\/preview-address$/, '更新分支预览地址'],
    [/^POST \/branches\/[^/]+\/preview-address\/visit-conflict$/, '记录预览地址冲突访问'],
    [/^POST \/branches\/[^/]+\/preview-address\/verify$/, '验证分支预览地址'],
    [/^GET \/branches\/[^/]+\/container-log-archives$/, '列出分支容器日志归档'],
    [/^POST \/branches\/[^/]+\/storage\/provision$/, '配置分支存储'],
  ];

  return { staticMap, patterns };
}

const activityClients = new Set<express.Response>();
const branchActivityClients = new Set<express.Response>();
function subscribeBranchActivity(res: express.Response) {
  // Same replay and ordering as /api/activity-stream, with a distinct SSE event type.
  for (const event of activityBuffer) res.write(`event: activity\ndata: ${JSON.stringify(event)}\n\n`);
  branchActivityClients.add(res);
  res.once('close', () => branchActivityClients.delete(res));
}
let activitySeq = 0;
export function nextActivitySeq(): number { return ++activitySeq; }
const activityBuffer: ActivityEvent[] = []; // ring buffer, keep last 200
const ACTIVITY_BUFFER_MAX = 200;

export function broadcastActivity(event: ActivityEvent) {
  activityBuffer.push(event);
  if (activityBuffer.length > ACTIVITY_BUFFER_MAX) activityBuffer.shift();
  const data = JSON.stringify(event);
  for (const client of branchActivityClients) {
    try { client.write(`event: activity\ndata: ${data}\n\n`); } catch { branchActivityClients.delete(client); }
  }
  for (const client of activityClients) {
    try { client.write(`data: ${data}\n\n`); } catch { activityClients.delete(client); }
  }
}

// ── AI Pairing (router-style dynamic auth) ──
interface AiPairingRequest {
  id: string;
  agentName: string;
  purpose: string;
  createdAt: string;
  /** IP address of the requesting agent */
  ip: string;
}

interface ApprovedAiSession {
  id: string;
  agentName: string;
  token: string;
  approvedAt: string;
  /** Sessions expire after 24h by default */
  expiresAt: string;
}

const pendingAiRequests = new Map<string, AiPairingRequest>();
const approvedAiSessions = new Map<string, ApprovedAiSession>();
const aiPairingClients = new Set<express.Response>();

function broadcastAiPairing(event: string, data: unknown) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of aiPairingClients) {
    try { client.write(msg); } catch { aiPairingClients.delete(client); }
  }
}

/**
 * 被动授权的「发起申请 / 轮询结果」两个端点是 public(免密)—— 见
 * routes/access-requests.ts 顶部说明:agent 无任何预置凭据也要能发起。两种 auth
 * 模式(basic / github)的网关都必须放行这两条,否则 github 模式下 agent 会 401、
 * 整个特性走不通。集中在这里,避免两处网关各写一份导致漂移。
 */
function isPublicAccessRequestRoute(method: string, path: string): boolean {
  if (isMonitorOnboardingAgentRoute(method, path)) return true;
  if (method === 'POST' && path === '/api/identity-connections') return true;
  if (method === 'GET' && /^\/api\/identity-connections\/[^/]+$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/identity-connections\/[^/]+\/(?:ack|cancel)$/.test(path)) return true;
  if (isPublicAgentSetupRoute(method, path)) return true;
  if (method === 'GET' && /^\/api\/projects\/[^/]+\/access-status$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/projects\/[^/]+\/access-requests$/.test(path)) return true;
  if (method === 'GET' && /^\/api\/projects\/[^/]+\/access-requests\/[^/]+$/.test(path)) return true;
  if (method === 'POST' && path === '/api/bootstrap-access-requests') return true;
  if ((method === 'GET' || method === 'DELETE') && /^\/api\/bootstrap-access-requests\/[^/]+$/.test(path)) return true;
  // 构建队列健康探针（2026-07-16）：探针语义同 /healthz，供「任务调度」定时回归
  // 任务与外部监控免鉴权探测。端点响应已剥掉持有者身份 detail，只含结论与计数。
  if (method === 'GET' && path === '/api/cluster/build-gate/health') return true;
  // 项目初始化（2026-07-28）：发引导脚本与技能 zip，只读、不签发凭据。
  // 客户拿到任何 CDS 凭据之前就要能装技能，所以必须匿名可达。
  // 与 github-auth.ts PUBLIC_PATHS 保持同步。
  if (method === 'GET' && path === '/api/bootstrap/presets') return true;
  if (method === 'GET' && /^\/api\/bootstrap\/[a-z0-9-]+$/.test(path)) return true;
  if (method === 'GET' && path === '/api/skills/bundles') return true;
  if (method === 'GET' && /^\/api\/skills\/[a-z0-9-]+\/download$/.test(path)) return true;
  // 凭据自检（2026-09-01）：诊断一把过不了鉴权的凭据，必须在鉴权之前放行，
  // 否则它永远执行不到、只会再回一句「未授权」。出参不含明文与哈希。
  // 与 middleware/github-auth.ts 的 PUBLIC_PATHS 保持同步。
  if (method === 'GET' && path === '/api/credentials/self-check') return true;
  // 公开状态页（2026-09-11）：token 自鉴权（16 字节随机串，不可枚举），
  // 载荷由 public-status-board 白名单构造。只放行读取，不放行开关。
  // 与 middleware/github-auth.ts 的 PUBLIC_PATHS 保持同步。
  if (method === 'GET' && /^\/api\/public\/status\/[a-f0-9]{32}$/.test(path)) return true;
  if (method === 'GET' && /^\/api\/public\/design-boards\/[a-f0-9]{32}$/.test(path)) return true;
  if (method === 'GET' && /^\/b\/[a-f0-9]{32}$/.test(path)) return true;
  // CDS 自检（2026-09-16）：CDS 用监控自发现协议监控自己，探测器从本机回环打这条。
  // 出参只有数字与结论，不含地址、凭据、持有者身份。与 github-auth.ts PUBLIC_PATHS 保持同步。
  if (method === 'GET' && path === '/api/self-check') return true;
  return false;
}

function presentedAiAccessKey(req: express.Request): string | undefined {
  // Static mode: CDS_AI_ACCESS_KEY (canonical) 或 legacy AI_ACCESS_KEY 二者命中其一即放行；
  // dashboard customEnv 里的 AI_ACCESS_KEY 字段是用户在 UI 上配的另一个层面，
  // 字段名维持 AI_ACCESS_KEY 不动（用户可见，改名会破坏现有表单存档）。
  //
  // CDS-CLI-005 兼容：除了规范 header `x-ai-access-key`，还接受用户常误用的
  // `ai-access-key`（无 x- 前缀）和 `Authorization: Bearer <key>`。Express
  // 会把 header 名规范化为小写，所以这里只需要小写比较。
  return (req.headers['x-ai-access-key'] as string | undefined)
    || (req.headers['ai-access-key'] as string | undefined)
    || (() => {
        const auth = req.headers['authorization'] as string | undefined;
        if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
        return undefined;
      })();
}

type IdentityMember = PairingMember & { branchProjectId?: string };
export function projectKeyAllowsRequest(
  req: express.Request,
  key: NonNullable<ReturnType<StateService['findAgentKeyForAuth']>>,
  state: StateService,
  member?: IdentityMember,
): boolean {
  if (key.memberPrincipalId) {
    // These routes also pass through the member project guard and its response projections.
    // A device key cannot delegate to another node or acquire a separate machine capability.
    const url = req.path.replace(/\/+$/, '');
    if (member || !dtsCredentialAllowed(state, { kind: 'project-key', id: key.keyId }, key.projectId)) return false;
    // The scoped human middleware still validates each project, command and payload.
    // Existing preview-only devices do not gain access when the project setting changes.
    if (req.method === 'POST' && url === '/api/identity-connections') return true;
    const collaborationPath = /^\/api\/projects\/([^/]+)\/(design|planning)(?:\/|$)/.exec(url);
    const taskRead = req.method === 'GET' && /^\/api\/acceptance\/tasks\/[^/]+$/.test(url);
    if (collaborationPath || taskRead) {
      if (collaborationPath && collaborationPath[1] !== key.projectId) return false;
      const project = state.getProject(key.projectId);
      if (!project?.agentKeyCollaboration || project.mirror) return false;
      const source = state.getAgentKeys(key.projectId).find(k => k.id === key.keyId)?.issuedByCredentialId;
      if (!source || !state.getUserCredentials().some(c => c.id === source && c.memberScoped && c.projectCollaboration)) return false;
      return taskRead || ['GET', 'HEAD', 'POST', 'PUT'].includes(req.method);
    }
    return req.method === 'GET' && (
      /^\/api\/(?:config|credentials\/self-check|remote-branches|build-profiles)$/i.test(url)
      || /^\/api\/projects(?:\/[^/]+(?:\/(?:access-status|preview-mode))?)?$/i.test(url)
      || /^\/api\/branches(?:\/[^/]+(?:\/logs)?)?$/i.test(url)
      || /^\/api\/deployment-runs(?:\/[^/]+(?:\/(?:stream|diagnosis))?)?$/i.test(url)
    ) || req.method === 'POST' && /^\/api\/branches(?:\/[^/]+\/(?:pull|deploy|stop|restart|container-logs))?$/i.test(url);
  }
  const project = state.getProject(key.projectId);
  const collaboration = project?.agentKeyCollaboration === true;
  const legacy = isLegacyProjectAgentKey(key);
  if (!collaboration && legacy) return true;
  if (req.method === 'GET' && req.path === '/api/credentials/self-check') return true;
  if (isPublicAgentSetupRoute(req.method, req.path)) return true;
  const hasProjectAccess = key.projectAccess === 'rw' || key.projectAccess === 'admin';
  const url = req.path.replace(/^\/_cds\/api\//i, '/api/').replace(/\/+$/, '');
  const projectPath = /^\/api\/projects\/([^/]+)(\/.*)?$/i.exec(url);
  const designRouteBase = '/api/projects/:projectId/design';
  const isGlobalDraftMcp = req.method === 'POST' && /^\/api\/design\/mcp$/i.test(url);
  const normDesignPath = projectPath && /^\/design(?:\/|$)/i.test(projectPath[2] ?? '') ? normalizedDesignPath(url) : undefined;
  const isBoardRoute = Boolean(
    isGlobalDraftMcp || (normDesignPath && (
      normDesignPath === `${designRouteBase}/boards-mcp`
      || normDesignPath === `${designRouteBase}/boards`
      || normDesignPath === `${designRouteBase}/boards/map-import`
      || normDesignPath === `${designRouteBase}/boards/:boardId`
      || normDesignPath === `${designRouteBase}/boards/:boardId/merge`
      || normDesignPath === `${designRouteBase}/boards/:boardId/fidelity-check`
      || normDesignPath === `${designRouteBase}/boards/:boardId/sheets`
      || normDesignPath === `${designRouteBase}/boards/:boardId/sheets/:sheetId`
      || normDesignPath === `${designRouteBase}/boards/:boardId/cover`
      || normDesignPath === `${designRouteBase}/boards/:boardId/export`
      || normDesignPath === `${designRouteBase}/boards/:boardId/frames`
      || normDesignPath === `${designRouteBase}/boards/:boardId/frames/:frameId`
      || normDesignPath === `${designRouteBase}/boards/:boardId/frames/:frameId/decide`
      || normDesignPath === `${designRouteBase}/boards/:boardId/notes`
      || normDesignPath === `${designRouteBase}/boards/:boardId/notes/:noteId`
      || normDesignPath === `${designRouteBase}/boards/:boardId/edges/:edgeId`
      || normDesignPath === `${designRouteBase}/boards/:boardId/versions`
      || normDesignPath === `${designRouteBase}/boards/:boardId/versions/:version/rollback`
      || normDesignPath === `${designRouteBase}/boards/:boardId/shares`
      || normDesignPath === `${designRouteBase}/boards/:boardId/shares/:shareId`
    )),
  );
  const matchesTargetOrJointBoard = (rawTarget: string): boolean => {
    if (member) return member.projects[key.projectId] === rawTarget;
    const resolved = state.getProject(rawTarget);
    if (!resolved) return false;
    if (resolved.id === key.projectId) return true;
    return Boolean(isBoardRoute && !resolved.mirror && resolveJointBoardProjectIds(state, resolved.id).includes(key.projectId));
  };
  if (isGlobalDraftMcp) {
    const headerTarget = req.get('x-cds-project-id')?.trim();
    if (headerTarget && !matchesTargetOrJointBoard(headerTarget)) return false;
    if ([req.query.project, req.query.projectId].some(target => target !== undefined
      && (typeof target !== 'string' || (target.trim() !== '' && !matchesTargetOrJointBoard(target.trim()))))) return false;
  }
  if (collaboration) {
    if (!dtsCredentialAllowed(state, { kind: 'project-key', id: key.keyId }, key.projectId)) return false;
    if (!isGlobalDraftMcp && [req.query.project, req.query.projectId].some(target => target !== undefined
      && (typeof target !== 'string' || !matchesTargetOrJointBoard(target)))) return false;
    if (!projectPath) {
      // The submission body is parsed only after authentication. The operator router
      // binds the proposal and receipts to this credential, project and MongoDB.
      if (!member && (hasProjectAccess || legacy) && isProjectMongoApprovalRoute(req.method, req.path)) return true;
      if (isGlobalDraftMcp) {
        return Boolean(key.designAccess) || Boolean(key.planningAccess) || hasProjectAccess || legacy;
      }
      if (req.method === 'GET' && req.path === '/api/cluster/identity/status') return hasProjectAccess || legacy;
      if (!/^\/api(?:\/|$)/i.test(url) || isPublicAccessRequestRoute(req.method, url)) return true;
      if (/^\/api\/projects$/i.test(url)) return req.method === 'GET' || req.method === 'HEAD';
      if (/^\/api\/config$/i.test(url)) return req.method === 'GET' || req.method === 'HEAD';
      if (/^\/api\/env(?:\/[^/]+)?$/i.test(url)) {
        return req.method === 'GET' || req.method === 'HEAD' || req.method === 'PUT' || req.method === 'DELETE';
      }
      if (/^\/api\/infra(?:\/|$)/i.test(url)) {
        const read = req.method === 'GET' || req.method === 'HEAD';
        return read && /^\/api\/infra(?:\/(?:catalog|[^/]+\/(?:health|logs)))?$/i.test(url)
          || req.method === 'POST' && /^\/api\/infra\/[^/]+\/(?:start|stop|restart)$/i.test(url)
          || req.method === 'DELETE' && /^\/api\/infra\/[^/]+$/i.test(url)
          || (hasProjectAccess || legacy) && (req.method === 'POST' && /^\/api\/infra$/i.test(url)
            || req.method === 'PUT' && /^\/api\/infra\/[^/]+$/i.test(url));
      }
      if ((req.method === 'POST' && /^\/api\/releases\/targets(?:\/local-prod|\/[^/]+\/reclaim)?$/i.test(url))
        || (req.method === 'PATCH' && /^\/api\/releases\/targets\/[^/]+$/i.test(url))) return hasProjectAccess || legacy;
      if (/^\/api\/branches\/state-audit$/i.test(url)) return false;
      const segment = branchResourceSegment(url);
      if (segment) {
        if (member) {
          return (hasProjectAccess || legacy) && !!member.branchProjectId && member.branchProjectId === member.projects[key.projectId];
        }
        try {
          const branch = state.getBranch(decodeURIComponent(segment));
          if (!branch || (branch.projectId || 'default') !== key.projectId) return false;
          if (hasProjectAccess || legacy) return true;
          if (/\/database-init\/run$/i.test(url)) return false;
          return !project.inheritGlobalEnv || !/\/(?:container-env|container-exec|effective-env\/reveal)$/i.test(url);
        } catch { return false; }
      }
      const profilePath = /^\/api\/build-profiles\/([^/]+)(?:\/|$)/i.exec(url);
      if (profilePath && url.toLowerCase() !== '/api/build-profiles/bulk-set-modes') {
        try {
          const profile = state.getBuildProfile(decodeURIComponent(profilePath[1]));
          return Boolean(profile && (profile.projectId || 'default') === key.projectId);
        } catch { return false; }
      }
      // These controllers bind their objects to a project. System management
      // routes have no such owner and are not part of project collaboration.
      return /^\/api\/(?:branches|remote-branches|build-profiles|deployment-runs|deployment-versions|releases|scheduled-jobs|reports|report-folders|acceptance|uptime|code-reviews|dts|bug-reports|notices|cds-events)(?:\/|$)/i.test(url)
        || /^\/api\/overview\/topology$/i.test(url);
    }
  }
  if (!projectPath) {
    if (isGlobalDraftMcp) {
      return Boolean(key.designAccess) || Boolean(key.planningAccess) || hasProjectAccess || legacy;
    }
    return hasProjectAccess;
  }
  let isSameBoundProject = false;
  try {
    const target = decodeURIComponent(projectPath[1]);
    if (!matchesTargetOrJointBoard(target)) return false;
    isSameBoundProject = member
      ? member.projects[key.projectId] === target
      : state.getProject(target)?.id === key.projectId;
  } catch { return false; }
  const suffix = projectPath[2]?.toLowerCase() ?? '';
  const method = req.method;
  const read = method === 'GET' || method === 'HEAD';
  if (collaboration && isSameBoundProject) {
    if (suffix === '' && method === 'DELETE') return legacy || key.projectAccess === 'admin';
    if (/^\/migrat(?:e|ion)(?:\/|$)/.test(suffix) || !read && /^\/github\/(?:link|unlink)$/.test(suffix)) return false;
    if (!hasProjectAccess && !legacy && /^\/clone(?:\/|$)/.test(suffix)) return false;
    if (!/^\/agent-keys(?:\/|$)/.test(suffix)) return true;
  }
  if (/^\/design(?:\/|$)/.test(suffix)) {
    const route = designRouteBase;
    const path = normDesignPath;
    // 设计草稿（BRD-*）随项目走、同仓联合项目共享且免申请 design-publish 权限：任何有效的项目级凭据均可直接管理草稿；正式设计稿（DSN-*）仍严格要求目标项目 designAccess。
    if (isBoardRoute && (Boolean(key.designAccess) || Boolean(key.planningAccess) || hasProjectAccess || legacy)) {
      return (read && (path === `${route}/boards` || path === `${route}/boards/:boardId`
          || path === `${route}/boards/:boardId/cover` || path === `${route}/boards/:boardId/export`
          || path === `${route}/boards/:boardId/versions` || path === `${route}/boards/:boardId/sheets`))
        || (method === 'POST' && (path === `${route}/boards-mcp` || path === `${route}/boards` || path === `${route}/boards/map-import`
          || path === `${route}/boards/:boardId/merge` || path === `${route}/boards/:boardId/fidelity-check` || path === `${route}/boards/:boardId/sheets`
          || path === `${route}/boards/:boardId/frames` || path === `${route}/boards/:boardId/frames/:frameId/decide`
          || path === `${route}/boards/:boardId/notes`
          || path === `${route}/boards/:boardId/versions` || path === `${route}/boards/:boardId/versions/:version/rollback`
          || path === `${route}/boards/:boardId/shares`))
        || (method === 'PUT' && (path === `${route}/boards/:boardId` || path === `${route}/boards/:boardId/frames`
          || path === `${route}/boards/:boardId/sheets/:sheetId`))
        || (method === 'DELETE' && (path === `${route}/boards/:boardId` || path === `${route}/boards/:boardId/sheets/:sheetId`
          || path === `${route}/boards/:boardId/frames/:frameId` || path === `${route}/boards/:boardId/notes/:noteId`
          || path === `${route}/boards/:boardId/edges/:edgeId` || path === `${route}/boards/:boardId/shares/:shareId`));
    }
    if (!isSameBoundProject) return false;
    if (!key.designAccess) return false;
    return read && (path === route || path === `${route}/intake` || path === `${route}/diff` || path === `${route}/installed`
      || path === `${route}/artifacts/:artifactId`)
      || ((key.designAccess === 'feedback' || key.designAccess === 'publish') && method === 'POST'
        && (path === `${route}/feedback` || path === `${route}/feedback/attachments`))
      || (key.designAccess === 'publish' && method === 'POST'
        && (path === `${route}/packages` || path === `${route}/frameworks/publish` || path === `${route}/handoff/check`
          || path === `${route}/acceptance/recheck`));
  }
  if (/^\/planning(?:\/|$)/.test(suffix)) {
    const path = normalizedPlanningPath(url);
    return Boolean(path && key.planningAccess && (read
      || (key.planningAccess === 'propose' && method === 'POST'
        && (path === '/api/projects/:projectId/planning/commands'
          || path === '/api/projects/:projectId/planning/decision-confirmations'
          || path === '/api/projects/:projectId/planning/curate-design'))));
  }
  if (key.designAccess && method === 'POST' && suffix === '/access-requests') return true;
  if (/^\/agent-keys(?:\/|$)/.test(suffix)) {
    return key.projectAccess === 'admin' && (read || method === 'DELETE');
  }
  if (suffix === '' && method === 'DELETE') return key.projectAccess === 'admin';
  // 提速建议是给智能体读的，任何绑定本项目的凭据都能读。
  if (read && isSameBoundProject && /^\/speed\/(?:endpoint|report)$/.test(suffix)) return true;
  return hasProjectAccess;
}

/** Check if a request is from an approved AI session */
function resolveAiSession(req: express.Request, stateService?: StateService, member?: IdentityMember): ApprovedAiSession | null {
  const cluster = trustedClusterIdentity(req);
  if (cluster) return cluster.aiSession ?? null;
  const headerKey = presentedAiAccessKey(req);
  if (headerKey) {
    const processKey = process.env.CDS_AI_ACCESS_KEY || process.env.AI_ACCESS_KEY;
    const customKey = stateService?.getCustomEnv()?.['AI_ACCESS_KEY'];
    if ((processKey && headerKey === processKey) || (customKey && headerKey === customKey)) {
      return { id: 'static', agentName: 'AI (static key)', token: headerKey, approvedAt: '', expiresAt: '' };
    }
    // MAP/CDS system connection long token. This token is the user-approved,
    // long-lived authorization handed to an external system (MAP) after
    // /api/cds-system/connections/authorize. It is deliberately NOT equivalent
    // to a CDS admin key: it only reaches the routes declared in
    // connection-token-routes.ts, and each of those declares the scope it needs.
    // Keep the list there, not here — see that file for why.
    const connectionScope = stateService
      ? connectionTokenRequiredScope(req.method, req.path, req.query as Record<string, unknown>)
      : null;
    if (stateService && connectionScope) {
      const hash = crypto.createHash('sha256').update(headerKey).digest('hex');
      const connection = stateService.findActiveCdsConnectionByLongTokenHash(hash);
      const id = connection?.projectId;
      const local = id && member && Object.hasOwn(member.projects, id) ? member.projects[id] : undefined;
      const projectPath = /^\/api\/projects\/([^/]+)\/(?:agent-runtime-providers|agent-sessions(?:\/[^/]+)*?)$/.exec(req.path);
      const partnerBaseUrl = member && connection?.partnerKind === 'map' ? clusterMapOrigin(connection.partnerBaseUrl) : undefined;
      const mapConnection = connection && id && local && partnerBaseUrl && projectPath?.[1] === encodeURIComponent(local)
        && stateService.getProject(id)
        ? { id: connection.id, projectId: id, scopes: connection.scopes, partnerBaseUrl }
        : undefined;
      const expires = connection?.longTokenExpiresAt;
      if (connection && connection.clusterMemberId === member?.nodeId && (!member || mapConnection)
        && (!expires || Date.parse(expires) > Date.now()) && connection.scopes.includes(connectionScope)) {
        if (mapConnection) Object.assign(req, { clusterMapConnection: mapConnection });
        // 「最近用过」节流写：每次更新都会把整份状态存一遍，而报告只读放开之后
        // 一轮自动刷新会打出几百个请求。判据见 connection-token-routes.ts。
        const nowIso = new Date().toISOString();
        if (shouldRecordConnectionUse(connection.lastUsedAt, nowIso)) {
          stateService.updateCdsConnection(connection.id, { lastUsedAt: nowIso });
        }
        return {
          id: `cds-connection:${connection.id}`,
          agentName: `MAP (${connection.partnerName || connection.partnerId || connection.id})`,
          token: headerKey,
          approvedAt: connection.activatedAt || connection.createdAt,
          expiresAt: connection.longTokenExpiresAt || '',
        };
      }
    }
    // 用户级凭证（cdsu_<suffix>）—— 「发钥匙的钥匙」。
    //
    // 它的权限刻意最窄、寿命最长：只能建项目、列项目、为已授权项目签发项目级
    // 凭证。可达路由由 userCredentialRouteAllowed 一处收口 —— 不在表里就**不签发
    // 会话**，等同未授权。这是「只授权不操作」的落点：不这样做，「发钥匙的钥匙」
    // 会悄悄长成万能钥匙，正是第一阶段那把 access key 的老路（权限太大、
    // 多项目时容易删错项目）。
    if (stateService && headerKey.startsWith('cdsu_')) {
      if (!userCredentialRouteAllowed(req.method, req.path)) return null;
      const principalCtx = resolveUserCredential(stateService, headerKey);
      if (principalCtx) {
        if (member && stateService.getUserCredentials().some(credential =>
          credential.id === principalCtx.credentialId && credential.memberScoped)) return null;
        (req as unknown as { cdsPrincipal?: { principalId: string; credentialId: string } })
          .cdsPrincipal = principalCtx;
        return {
          id: `principal:${principalCtx.principalId}`,
          agentName: `AI (user credential ${principalCtx.principalId})`,
          token: headerKey,
          approvedAt: '',
          expiresAt: '',
        };
      }
      return null;
    }

    // Project-scoped Agent Key (cdsp_<slugHead>_<suffix>). Matches the
    // per-project store seeded via POST /api/projects/:id/agent-keys;
    // returns a synthetic session AND stamps req.cdsProjectKey so the
    // project-scoped routes can enforce "this key can only touch its
    // own project" (see assertProjectAccess in routes/projects.ts).
    if (stateService && headerKey.startsWith('cdsp_')) {
      const match = stateService.findAgentKeyForAuth(headerKey);
      if (match) {
        if (!projectKeyAllowsRequest(req, match, stateService, member)) return null;
        stateService.touchAgentKeyLastUsed(match.projectId, match.keyId);
        (req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } })
          .cdsProjectKey = match;
        return {
          id: `projkey:${match.keyId}`,
          agentName: `AI (project key ${match.projectId})`,
          token: headerKey,
          approvedAt: '',
          expiresAt: '',
        };
      }
    }
    // Global (cdsg_<suffix>) Agent Key. Carries an explicit access scope
    // (create-projects and/or a set/'all' of existing projects). We stamp
    // req.cdsAccess so the enforcement hook (assertProjectAccess /
    // POST /api/projects in routes/projects.ts) can honor it. Legacy keys
    // resolve to full admin (see state.ts resolveGlobalAgentKeyAccess), so
    // no regression.
    if (stateService && headerKey.startsWith('cdsg_')) {
      const match = stateService.findGlobalAgentKeyForAuth(headerKey);
      if (match) {
        stateService.touchGlobalAgentKeyLastUsed(match.keyId);
        (req as unknown as { cdsAccess?: { keyId: string; access: AgentKeyAccess } })
          .cdsAccess = { keyId: match.keyId, access: match.access };
        stampSingleProjectScope(req, match);
        return {
          id: `globalkey:${match.keyId}`,
          agentName: `AI (global key ${match.keyId})`,
          token: headerKey,
          approvedAt: '',
          expiresAt: '',
        };
      }
    }
  }

  // Dynamic mode: approved pairing token
  const aiToken = req.headers['x-cds-ai-token'] as string | undefined;
  if (aiToken) {
    for (const session of approvedAiSessions.values()) {
      if (session.token === aiToken && new Date(session.expiresAt) > new Date()) {
        return session;
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 发布中断收敛的启动 + 周期接线（阶段一 · 止血）
 *
 * 分支部署那条链路已经有这套东西了（deploymentRunService.reconcileInterrupted +
 * 每 5 分钟收割）；生产发布这条一直没有，代价更大：CDS 自更新/重启把在途发布的
 * 执行体带走后，ReleaseRun 永远停在 running，在途守卫会因此拒绝该目标的一切新
 * 发布——这个发布目标从此发不出去，只能改库。自更新是 CDS 的日常操作。
 *
 * 收割器自身不许拖垮主流程：同步抛错、异步 reject 一律吞掉并落一条 warn；
 * 上一轮没跑完就跳过这一轮（不叠加）。
 * ------------------------------------------------------------------ */

export interface ReleaseReconcileOutcome {
  /** 本轮收敛的发布 run 数量。 */
  reconciled: number;
}

export interface ReleaseReconcileOptions {
  /**
   * 启动收敛：把**所有**持久化的非终态 run 直接判失败，不看心跳新鲜度。
   * 进程刚起来时不可能持有任何执行体，心跳是上一个已死进程打的，用它当活性证据
   * 只会让刚打过心跳就被重启的发布继续堵住目标至少 15 分钟（Codex PR #1273 P1）。
   */
  assumeAllOrphaned?: boolean;
}

/** 跨轨道契约：ReleaseService 暴露的中断收敛入口（同步或异步均可）。 */
export interface ReleaseRunReconciler {
  reconcileInterruptedReleases(
    now?: Date,
    options?: ReleaseReconcileOptions,
  ): ReleaseReconcileOutcome | Promise<ReleaseReconcileOutcome>;
}

/** 与部署侧收割周期同频（deployment-run 也是 5 分钟）。 */
export const RELEASE_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

export interface ReleaseRunReaperDeps {
  service: ReleaseRunReconciler;
  intervalMs?: number;
  /** 便于注入假定时器做回归；默认 setInterval。 */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (handle: { unref?: () => void }) => void;
  log?: (message: string) => void;
}

export interface ReleaseRunReaperHandle {
  /** 立刻收一轮（启动时先跑的就是它）。 */
  reapNow: () => void;
  stop: () => void;
}

export function startReleaseRunReaper(deps: ReleaseRunReaperDeps): ReleaseRunReaperHandle {
  const log = deps.log ?? ((message: string) => console.warn(message));
  const reconcile = deps.service?.reconcileInterruptedReleases;
  if (typeof reconcile !== 'function') {
    // 契约被改名/漏实现时必须出声：静默跳过等于把「发布目标锁死」这个故障留在原地。
    log('[release-run] ReleaseService 未提供 reconcileInterruptedReleases，发布中断收敛未启用');
    return { reapNow: () => {}, stop: () => {} };
  }

  let busy = false;
  // 第一轮 = 启动收敛：此刻本进程不可能有任何执行体，所有非终态 run 都已orphan，
  // 不该再用「上一个已死进程打的心跳」当活性证据放它们过。之后的周期轮必须看心跳，
  // 否则会误杀正在正常执行的发布。
  let startupPass = true;
  const finish = (outcome: ReleaseReconcileOutcome | undefined, wasStartup: boolean) => {
    busy = false;
    const count = Number(outcome?.reconciled ?? 0);
    if (count > 0) {
      log(wasStartup
        ? `[release-run] 启动收敛：${count} 个被重启打断的发布已收敛为失败，对应发布目标已释放`
        : `[release-run] 周期收割：${count} 个心跳过期的发布已收敛为失败，对应发布目标已释放`);
    }
  };
  const fail = (err: unknown) => {
    busy = false;
    log(`[release-run] 周期收割失败: ${(err as Error)?.message ?? String(err)}`);
  };

  const reapNow = () => {
    if (busy) return;
    busy = true;
    const wasStartup = startupPass;
    startupPass = false;
    try {
      const result = deps.service.reconcileInterruptedReleases(undefined, {
        assumeAllOrphaned: wasStartup,
      });
      if (result && typeof (result as Promise<ReleaseReconcileOutcome>).then === 'function') {
        void (result as Promise<ReleaseReconcileOutcome>).then((o) => finish(o, wasStartup), fail);
        return;
      }
      finish(result as ReleaseReconcileOutcome, wasStartup);
    } catch (err) {
      fail(err);
    }
  };

  // 启动先收一轮：重启正是执行体丢失的时刻，不能等满一个周期才发现。
  reapNow();

  const setTimer = deps.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearInterval(handle as unknown as NodeJS.Timeout));
  const timer = setTimer(reapNow, deps.intervalMs ?? RELEASE_RECONCILE_INTERVAL_MS);
  timer?.unref?.();
  return { reapNow, stop: () => clearTimer(timer) };
}

/** Shared authority decision for both the control plane and the identity-only process.
 * The latter has no system password, legacy machine credential or pairing issuer. */
export function clusterIdentityResolver(options: {
  clusterIdentity: ClusterIdentityService;
  currentState: () => StateService;
  authService: AuthService | null;
  disabled: boolean;
  cookieSecure: boolean;
  hostSessionCookies: boolean;
  sessionTtlMs: number;
  legacy?: { username: string; password: () => string; token: () => string };
}): express.RequestHandler {
  const { clusterIdentity, authService, disabled, legacy, cookieSecure, hostSessionCookies, sessionTtlMs } = options;
  return async (req, res, next) => {
    const stateService = options.currentState();
    res.locals.cdsSuppressRequestBodyLog = true;
    res.setHeader('Cache-Control', 'no-store');
    const member = clusterIdentity.memberOf(req);
    const config = clusterIdentity.getConfig();
    if (!member || config?.role !== 'authority' || disabled) {
      res.status(401).json({ error: 'cluster_member_rejected' }); return;
    }
    const method = req.body?.method, target = req.body?.path;
    if (typeof method !== 'string' || !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)
      || typeof target !== 'string' || target.length > 4096 || !target.startsWith('/') || target.startsWith('//')) {
      res.status(400).json({ error: 'cluster_request_invalid' }); return;
    }
    try {
      const virtual = Object.create(req) as express.Request;
      virtual.method = method; virtual.url = target; virtual.originalUrl = target;
      virtual.query = Object.fromEntries(new URL(target, 'http://cluster.local').searchParams);
      let user = (req as express.Request & { cdsUser?: CdsUser }).cdsUser;
      let session: ClusterIdentityContext['session'];
      let basicHuman = false;
      if (!user && authService) {
        const token = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
        const current = await authService.validateSession(token ?? null);
        if (current) {
          user = current.user; session = { createdAt: current.session.createdAt, expiresAt: current.session.expiresAt };
          if (current.renewed && token) res.setHeader('Set-Cookie', buildAccountSessionCookies(current.session, cookieSecure, hostSessionCookies));
        }
      }
      if (!user && legacy && verifyHumanSessionToken(readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies)), legacy.username, legacy.password(), sessionTtlMs)) {
        user = legacyAuthUser(legacy.username, 'basic'); basicHuman = true;
        res.setHeader('Set-Cookie', basicSessionCookie(issueHumanSessionToken(legacy.username, legacy.password()), sessionTtlMs, cookieSecure, hostSessionCookies));
      }
      if (user && !session) session = { createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + sessionTtlMs).toISOString() };
      const legacyMachine = !user && legacy && tokenMatches(req.headers['x-cds-token'] as string | undefined, legacy.token());
      const branchProjectId = typeof req.body.branchProjectId === 'string' ? req.body.branchProjectId : undefined;
      const aiSession = user ? null : resolveAiSession(virtual, stateService, { ...member, branchProjectId }) || (legacyMachine
        ? { id: 'legacy-machine', agentName: 'AI (legacy machine credential)', token: '', approvedAt: '', expiresAt: '' } : null);
      if (!user && !aiSession) { res.status(401).json({ error: 'cluster_credential_rejected' }); return; }
      const stamps = virtual as express.Request & {
        cdsProjectKey?: ClusterIdentityContext['projectKey']; cdsAccess?: ClusterIdentityContext['access']; cdsPrincipal?: ClusterIdentityContext['principal'];
        clusterMapConnection?: ClusterMapConnection;
      };
      const humanReq = { cdsUser: user, cdsSession: session, _cdsBasicHumanAuth: basicHuman };
      const versionRoute = method === 'GET'
        ? /^\/api\/projects\/([^/]+)\/(?:agent-requests|agent-runtime-providers)$/.exec(virtual.path)
        : method === 'POST' ? /^\/api\/projects\/([^/]+)\/agent-runtime-version$/.exec(virtual.path) : null;
      const canonicalProject = versionRoute && isHumanSystemOwner(humanReq)
        ? Object.entries(member.projects).find(([, local]) => encodeURIComponent(local) === versionRoute[1])?.[0]
        : undefined;
      const origins = canonicalProject ? new Set(stateService.getActiveCdsConnections()
        .filter(connection => connection.clusterMemberId === member.nodeId && connection.projectId === canonicalProject
          && connection.partnerKind === 'map' && CLUSTER_MAP_SCOPES.every(scope => connection.scopes.includes(scope))
          && (!connection.longTokenExpiresAt || Date.parse(connection.longTokenExpiresAt) > Date.now()))
        .map(connection => clusterMapOrigin(connection.partnerBaseUrl))
        .filter((origin): origin is string => !!origin)) : undefined;
      const uniqueOrigin = origins?.size === 1 ? origins.values().next().value : undefined;
      const context: ClusterIdentityContext = {
        clusterId: config.clusterId, authorityNodeId: config.nodeId, nodeId: member.nodeId,
        ...(canonicalProject && uniqueOrigin ? { mapConnectionOrigin: { projectId: canonicalProject, origin: uniqueOrigin } } : {}),
        ...(user ? { user: toPublicUser(user) as CdsUser, session, basicHuman,
          humanProjects: stateService.getProjects().filter(p => clusterHumanProjectAccess(humanReq, stateService, p.id)).map(p => p.id) } : {}),
        ...(aiSession ? { aiSession: { ...aiSession, token: '' }, projectKey: stamps.cdsProjectKey, access: stamps.cdsAccess,
          principal: stamps.cdsPrincipal, mapConnection: stamps.clusterMapConnection } : {}),
        ...(stamps.cdsPrincipal ? { principalProjects: stateService.getProjectGrants()
          .filter(g => g.principalId === stamps.cdsPrincipal!.principalId && !g.revokedAt)
          .map(g => g.projectId)
          .filter(id => { const ids = stateService.getUserCredentials().find(c => c.id === stamps.cdsPrincipal!.credentialId)?.projectIds;
            return !ids || ids.includes(id); }) } : {}),
      };
      res.json({ ...context, projects: member.projects, projectRepositories: Object.fromEntries(Object.keys(member.projects)
        .map(id => [id, clusterProjectRepository(stateService.getProject(id))])) });
    } catch (error) { next(error); }
  };
}

// The normal server authenticates in middleware. The standalone issuer has no
// such middleware and must verify a durable Agent grant against this request's
// majority snapshot before sending any registered member URLs to the CLI.
export function clusterAgentDiscovery(cluster: ClusterIdentityService, state: () => StateService): express.RequestHandler {
  return (req, res) => {
    const session = resolveAiSession(req, state());
    if (!session || !(session.id.startsWith('projkey:') || session.id.startsWith('globalkey:'))) {
      res.status(401).json({ error: 'cluster_credential_rejected' });
      return;
    }
    sendClusterIdentityStatus(req, res, cluster);
  };
}

function sendClusterIdentityStatus(req: express.Request, res: express.Response, clusterIdentity: ClusterIdentityService) {
  const status = clusterIdentity.status();
  const context = trustedClusterIdentity(req);
  if (context?.unavailableProjects && (isSystemAdministrator(context.user) || context.aiSession?.id === 'static')) {
    Object.assign(status, { unavailableProjects: context.unavailableProjects });
  }
  const projectId = (req as express.Request & { cdsProjectKey?: { projectId: string } }).cdsProjectKey?.projectId;
  if (projectId && 'members' in status && status.members) {
    status.members = status.members.map(m => ({ ...m, projects: Object.fromEntries(Object.entries(m.projects).filter(([id]) => id === projectId)) }));
  }
  if (projectId && 'projects' in status && status.projects) status.projects = Object.fromEntries(Object.entries(status.projects).filter(([, local]) => local === projectId));
  const access = (req as express.Request & { cdsAccess?: { access: AgentKeyAccess } }).cdsAccess?.access;
  if (access && access.projects !== 'all' && !projectId && 'members' in status && status.members) {
    status.members = status.members.map(m => ({ ...m, projects: Object.fromEntries(Object.entries(m.projects).filter(([id]) => access.projects.includes(id))) }));
  }
  res.setHeader('Cache-Control', 'no-store'); res.json(status);
}

export function createServer(deps: ServerDeps): express.Express {
  const app = express();
  let designBoardsRef: DesignBoardService | undefined;
  const clusterIdentity = new ClusterIdentityService(deps.config.repoRoot, deps.stateService, deps.serverEventLogStore);
  const planningMongoUri = process.env.CDS_STORAGE_MODE === 'json' ? undefined : process.env.CDS_MONGO_URI;
  const workspaceStateDirectory = path.dirname(deps.stateFile ?? path.join(deps.config.repoRoot, '.cds', 'state.json'));
  const healingPreview = isPreviewInstance() && process.env.CDS_HEALING !== '0' ? createHealingPreview() : undefined;
  if (healingPreview) deps.registerResourceShutdown?.(() => healingPreview.close());
  const healing = isPreviewInstance() ? undefined : deps.healing ?? (deps.registerResourceShutdown && deps.config.mode !== 'executor'
    && clusterIdentity.getConfig()?.role !== 'member' && process.env.CDS_HEALING !== '0'
    ? new HealingService(planningMongoUri
      ? new MongoHealingStore(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db')
      : new LocalHealingStore(path.join(workspaceStateDirectory, 'healing', 'issues.json')),
    { paused: process.env.CDS_HEALING_AGENT === '0', investigations: configuredInvestigations,
      related: (task, at, day) => relatedDeployments(deps.stateService, task, at, day) }) : undefined);
  const observations = healing && healingSources(healing, deps.stateService);
  if (healing && observations) {
    deps.registerHealingHealth?.(() => healing.health());
    const unsubscribe = platformTasks.onFailure(observations.platform);
    healing.start(healingDayReader(deps.stateService, platformTasks, deps.serverEventLogStore,
      Date.now(), MAX_DEPLOYMENT_RUNS_PER_PROJECT, deps.healingLogStatus));
    deps.registerResourceShutdown?.(async () => { unsubscribe(); await healing.close(); });
  }
  const acceptanceTaskService = new AcceptanceTaskService(deps.stateService);
  const acceptanceLeaseReaper = startAcceptanceLeaseReaper(acceptanceTaskService);
  // 服务启动即收敛，支持测试/宿主关闭时清理定时器；不另造分布式任务队列。
  app.locals.acceptanceTaskService = acceptanceTaskService;
  app.locals.stopAcceptanceLeaseReaper = acceptanceLeaseReaper.stop;
  app.once('close', acceptanceLeaseReaper.stop);
  deps.registerResourceShutdown?.(async () => acceptanceLeaseReaper.stop());
  const selfMaintenance = deps.selfMaintenanceRuntime ?? new SelfMaintenanceRuntime(deps.shell, deps.config.repoRoot, view => {
    deps.serverEventLogStore?.record({ category: 'system', severity: 'warn', source: 'self-maintenance',
      action: 'self-maintenance.stop-unconfirmed', message: 'CDS 维护写者正在停止或等待清理确认，后继维护请求仍被拒绝。',
      details: { selfMaintenance: view } });
    console.warn('[self-maintenance] CDS 维护写者正在停止或等待清理确认，请检查维护状态。');
  });
  deps.registerResourceShutdown?.(() => selfMaintenance.close());
  app.disable('x-powered-by');
  const configuredPublicBaseUrl = process.env.CDS_PUBLIC_BASE_URL?.trim();
  const passkeyOrigin = trustedAuthOrigin(configuredPublicBaseUrl);
  const memberAlternate = previewAlternate(deps.config.repoRoot, passkeyOrigin?.origin);
  const dashboardPasskeys = process.env.CDS_PASSKEYS_ENABLED === '1';
  const hostedSiteLogin = process.env.CDS_HOSTED_SSO_ENABLED === '1'
    && Boolean(deps.authStore?.oidcArtifacts) && Number(process.versions.node.split('.')[0]) >= 22;
  // Both features need host-only sessions. A preview origin must never provide an issuer session.
  const hostSessionCookies = Boolean(passkeyOrigin && (hostedSiteLogin || (dashboardPasskeys && deps.authStore?.passkeys)));
  const credentialRotationService = new InfraCredentialRotationService(
    new StateInfraCredentialRotationStore(deps.stateService),
    new ProjectSharedCredentialRotationBackend(
      deps.stateService,
      new CdsRotationConsumerCoordinator(deps.stateService, deps.config),
      undefined,
      undefined,
      {
        recreate: async (service) => {
          // Credential replacement requires recreation authority before stopping the old DB.
          const accepted = await deps.containerService.preflightInfraStorage(service);
          await deps.containerService.stopInfraService(accepted.containerName);
          await deps.containerService.startInfraService(accepted, deps.stateService.getCustomEnv(service.projectId));
          deps.stateService.updateInfraService(service.id, { status: 'running', errorMessage: undefined }, service.projectId);
          deps.stateService.save();
          await deps.stateService.flush();
        },
      },
    ),
  );
  const deploymentRunService = new DeploymentRunService(deps.stateService, {
    onFailure: observations?.deployment,
    intentKeyDirectory: deps.stateFile ? path.dirname(deps.stateFile) : undefined,
    isExecutionWaiting: (run, now) => Boolean(run.operationId && run.operationGeneration !== undefined
      && (deploymentPhaseBudget.waitingOperation(run.operationId, run.operationGeneration)?.deadlineAt || 0) > now.getTime()),
  });
  if (deps.branchOperationCoordinator && deps.config.mode !== 'executor') {
    const restored = deploymentRunService.restoreQueued(deps.branchOperationCoordinator);
    if (restored.length) console.warn(`[deployment-run] 已恢复 ${restored.length} 个尚未执行的排队意图`);
  }
  const deploymentVersionService = new DeploymentVersionService(deps.stateService);
  const managedProjectService = new ManagedProjectService(deps.stateService);
  const aiExplanationEndpoint = String(process.env.CDS_AI_EXPLANATION_GATEWAY_URL || '').trim();
  const aiExplanationModel = String(process.env.CDS_AI_EXPLANATION_MODEL || '').trim();
  const deploymentDiagnosisService = new DeploymentDiagnosisService(
    deploymentRunService,
    deploymentVersionService,
    aiExplanationEndpoint && aiExplanationModel
      ? new GatewayDeploymentExplanationProvider({
          endpoint: aiExplanationEndpoint,
          model: aiExplanationModel,
          apiKey: String(process.env.CDS_AI_EXPLANATION_GATEWAY_KEY || '').trim() || undefined,
        })
      : undefined,
  );
  {
    // 启动收尸：上一个进程留下的在途 run 一律收掉，不等 15 分钟心跳阈值。
    const startedIso = (globalThis as unknown as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT;
    const startedAt = startedIso ? new Date(startedIso) : new Date();
    const orphaned = deploymentRunService.reconcileOrphanedByRestart(startedAt);
    if (orphaned.length > 0) {
      console.warn(`[deployment-run] 启动收尸：${orphaned.length} 个被上一次重启打断的 run 已收敛为失败 (${orphaned.map((r) => r.id).join(', ')})`);
    }
  }
  deploymentRunService.reconcileInterrupted();
  // 周期收割（2026-07-16 队列堵死复盘）：此前 reconcileInterrupted 只在启动时
  // 跑一次，重启前心跳仍新鲜的 run 会在重启后永远卡在 building（观测到 24h+
  // 的幽灵 run）。每 5 分钟收一轮：心跳停跳超过 15 分钟的非终结 run 收敛为
  // 失败（cds.run.interrupted，可重试）。合法排队/构建中的 run 由部署循环的
  // 事件持续刷新心跳，不会被误杀。
  {
    let runReaperBusy = false;
    const runReaper = setInterval(() => {
      if (runReaperBusy) return;
      runReaperBusy = true;
      try {
        const reconciled = deploymentRunService.reconcileInterrupted();
        if (reconciled.length > 0) {
          console.warn(`[deployment-run] 周期收割：${reconciled.length} 个心跳过期的 run 已收敛为失败 (${reconciled.map((r) => r.id).join(', ')})`);
        }
      } catch (err) {
        console.warn(`[deployment-run] 周期收割失败: ${(err as Error).message}`);
      } finally {
        runReaperBusy = false;
      }
    }, 5 * 60 * 1000);
    runReaper.unref?.();
  }
  // 生产发布侧的同款收割（阶段一 · 止血）：启动收一轮 + 每 5 分钟一轮，
  // 把「CDS 重启导致执行体丢失」的在途发布收敛成失败并释放在途守卫。
  const releaseHistory = new ReleaseTargetHistoryStore({ storePath: path.join(deps.config.repoRoot, '.cds', 'release-target-history.json') });
  const resolveReleaseRepository = (projectId: string) => resolveReleaseProjectRepository(deps.stateService, projectId, deps.config.repoRoot);
  const releaseGit = new ReleaseGovernanceGit(resolveReleaseRepository, projectId => deps.stateService.getProject(projectId)?.gitDefaultBranch || 'main',
    governanceGitRunner(deps.shell, repoRoot => resolveGitAuthEnv({repoRoot, config:deps.config, stateService:deps.stateService, githubApp:githubAppClient}),deps.serverEventLogStore));
  const releaseGovernance = new ReleaseGovernanceService(deps.stateService, releaseGit,
    (projectId, number) => releaseMergeBackReader(deps.stateService, githubAppClient, fetch, deps.serverEventLogStore)(projectId, number), undefined, releaseHistory);
  const releaseService = new ReleaseService(deps.stateService, {
    verifyProjectCI: (branch, sha, strategy, event) => verifyProjectReleaseCI(deps.stateService.getProject(branch.projectId), githubAppClient, branch, sha, strategy, undefined, event),
    governance: releaseGovernance,
    resolveProjectRepository: resolveReleaseRepository,
  });
  const releaseReconciler: ReleaseRunReconciler = releaseService;
  // 发布单只编排顺序，执行仍走上面这同一个 releaseService；归档旁听发布事件，留住完整输出。
  const releaseOrderStore = deps.releaseOrderStore ?? openLocalReleaseOrderStore(path.join(workspaceStateDirectory, 'release-orders.json'));
  deps.stateService.attachReleaseOrders(projectId => releaseOrderStore.list(projectId));
  const releaseOrders = new ReleaseOrderService(deps.stateService, releaseOrderStore, releaseService, releaseGovernance, deps.config);
  releaseOrders.start();
  deps.registerResourceShutdown?.(async () => { await releaseOrders.stop(); await releaseOrderStore.close(); });
  const releaseLogArchive = new ReleaseLogArchive(path.join(deps.config.repoRoot, '.cds', 'release-archive'), runId => {
    const id = releaseOrderStore.orderIdOfRun(runId);
    const order = id ? releaseOrderStore.get(id) : undefined;
    return order && { id: order.id, number: order.number };
  });
  const releaseCommitClock = new ReleaseCommitClock({ shell: deps.shell, storePath: path.join(deps.config.repoRoot, '.cds', 'release-commit-times.json'),
    logger: { warn: (m) => console.warn(m) } });
  startReleaseRunReaper({ service: releaseReconciler });
  // 远端现场巡检（阶段三 · 记账）：另起一个 starter 而不塞进上面的收割器 —— 收割器
  // 是纯内存状态机、从不外呼，混进 SSH 巡检后一台目标机器不通就会把它拖住，所有目标
  // 的在途 run 都释放不掉，失败语义也变糊（收敛失败还是网络失败？）。同频不同体。
  //
  // 告警出口在这里晚绑定：巡检模块不反向 import 事件总线，「这条要不要叫醒人」的判定
  // 只留在 CDS_EVENT_ALERT_CLASS 一处，不让存活监控一套、发布一套长出两条分发逻辑。
  setReleaseDriftNotifier((type, data) => { cdsEventsBus.publish(type, data); });
  startReleaseRemoteWatcher({
    listTargets: () => deps.stateService.getReleaseTargets(),
    releaseService,
  });

  // ── 服务端站内信账本（2026-07-29） ──
  //
  // CDS_EVENT_ALERT_CLASS 早就把「哪些事件够格叫醒人」收敛好了，但至今没有任何
  // 生产代码订阅它——铃装好了、线没接，于是发布失败在没人开着页面时彻底沉默。
  // 这段就是那根线：订阅总线 → 记进 .cds/notice-ledger.json → 可选外发到 MAP。
  // 专用通知 env 优先；没有时复用 CDS 系统设置里已经加密保存的 MAP 服务端接入，
  // 避免同一个 MAP 重复配两套 Token。两条都没有才如实记「未外发」。
  const getNoticeOutbound = () => resolveCurrentNoticeOutbound(process.env, () => (
    deps.stateService.getBugReportForwardingConfig() ?? resolveForwardConfig(process.env)
  ), () => {
    const stored = deps.stateService.getAlarmNotify();
    return stored ? { endpoint: stored.endpoint, keyId: stored.keyId, username: stored.username,
      privateKeyPem: stored.privateKey, targetUsername: stored.targetUsername } : mapNotifierConfigFromEnv(process.env);
  });
  const noticeLedger = new NoticeLedgerService({
    storePath: path.join(deps.config.repoRoot, '.cds', 'notice-ledger.json'),
    logger: { warn: (m) => console.warn(m) },
    // 删项目后旧通知的深链会 404，服务端在 GET 时惰性清掉（原前端探活逻辑搬过来）。
    projectExists: (projectId) => !!deps.stateService.getProject(projectId),
  });
  startNoticeLedger({
    ledger: noticeLedger,
    outbound: null,
    getOutbound: getNoticeOutbound,
    publish: (type, data) => { cdsEventsBus.publish(type, data); },
    logger: { warn: (m) => console.warn(m) },
  });
  const hostCapacityObservation = deps.hostCapacityObservation ?? new HostCapacityObservationService({
    reportPath: process.env.CDS_HOST_CAPACITY_REPORT_PATH,
    expectedHost: process.env.CDS_HOST_CAPACITY_EXPECTED_HOST,
    publish: (type, data) => { cdsEventsBus.publish(type, data); },
  });
  hostCapacityObservation.start();
  const hostCapacitySampling = new HostCapacitySamplingService({
    enabled: deps.stateService.getHostCapacitySamplingEnabled(),
    external: Boolean(process.env.CDS_HOST_CAPACITY_REPORT_PATH || process.env.CDS_HOST_CAPACITY_EXPECTED_HOST),
    stateDir: path.join(deps.config.repoRoot, '.cds', 'host-capacity'),
    roots: { 'cds-worktrees': deps.config.worktreeBase,
      ...(deps.config.reposBase ? { 'cds-repositories': deps.config.reposBase } : {}),
      'cds-build-cache': deps.stateService.getCacheBase(),
      'cds-skill-cache': path.join(deps.config.repoRoot, '.cds', 'skill-cache'),
      'containerd-image-content': path.join(process.env.CDS_CONTAINERD_DATA_ROOT || '/var/lib/containerd', 'io.containerd.content.v1.content'),
      ...Object.fromEntries(backupDirCandidates({ slug: deps.stateService.projectSlug, repoRoot: deps.config.repoRoot })
        .map((directory, index) => [`cds-backups-${index + 1}`, directory])),
    },
    observation: hostCapacityObservation,
    persist: enabled => deps.stateService.updateHostCapacitySamplingEnabled(enabled),
  });
  hostCapacitySampling.start();
  deps.registerResourceShutdown?.(async () => { hostCapacitySampling.stop(); hostCapacityObservation.stop(); });
  // 读写路由挂在下面全局认证网关之后（搜 createNoticesRouter），这里只做事件接线。
  const scheduledJobService = new ScheduledJobService({
    onFailure: observations?.job,
    stateService: deps.stateService,
    shell: deps.shell,
    config: {
      masterPort: deps.config.masterPort,
      repoRoot: deps.config.repoRoot,
      dockerNetwork: deps.config.dockerNetwork,
      // 首次定时发布时分支还没有历史发布记录，预览地址只能现推。
      previewDomain: deps.config.previewDomain,
      rootDomains: deps.config.rootDomains,
    },
    // 必须注入**上面那个** releaseService 实例，绝不能再 new 一个：
    // inFlight 表是实例私有的，多一个实例就多一张互不可见的表，settling 判定当场失明。
    // 路由侧曾经自建过第二个（debt #6），2026-07-29 已改为共用本实例 —— 这条不变式
    // 现在由 tests/services/release-service-single-instance.test.ts 守住。
    release: releaseService,
    mapMain: mapReleaseEvidence(deps.stateService, releaseGit, () => githubAppClient, deps.serverEventLogStore,
      defaultLocalhostDeploy(deps.config, deps.stateService)),
    // 治理事件（待人工确认 / 自动停用）走同一条总线 → 站内信账本，
    // 不另造通知路径（否则会长出「定时发布一套、发布一套」两条分发逻辑）。
    publishEvent: (type, data) => { cdsEventsBus.publish(type, data); },
  });
  scheduledJobService.start();
  app.set('etag', false);            // Disable ETag — prevents 304 on API polling (CDS is a dev tool, caching is misleading)
  // `/_cds/api/*` is the control-plane passthrough path used by preview
  // pages and the dashboard when `/api/*` might be claimed by a branch app.
  // The forwarder already strips `/_cds`; direct master traffic must do the
  // same before body parsing/routing, otherwise Express falls through to the
  // React SPA and returns HTML for an API request.
  const routeTiming = deps.routeProbeTiming ?? new RouteProbeTiming();
  app.use((req, res, next) => {
    routeTiming.observe(req, res);
    const url = req.url || '';
    if (url === '/_cds/api' || url.startsWith('/_cds/api/')) {
      req.url = url.slice('/_cds'.length) || '/api';
    }
    if (isImprovementPath(req.path)) res.set('Cache-Control', 'private, no-store');
    next();
  });
  let resolvePanelSso: () => HostedSso | undefined = () => undefined;
  if (passkeyOrigin && hostSessionCookies) app.use(protectHostedSsoControlBrowser(passkeyOrigin,
    () => resolvePanelSso(), request => Boolean(clusterIdentity.memberOf(request)),
    request => clusterIdentity.isHandoffNavigation(request)));
  // SSE 长连接计数（2026-10-08 卡顿复盘，药方第 1 步）：挂在所有路由之前，一处覆盖
  // 全部 text/event-stream 端点；非 SSE 响应只多两个闭包。数据见
  // GET /api/cds-system/diagnostics/main-thread 的 mainThread.sseOpen / sse。
  app.use(sseConnectionTrackerMiddleware);
  const switchDomain = deps.config.switchDomain?.toLowerCase();
  const isSwitchHost = (req: express.Request) => switchDomain && (req.headers.host || '').split(':')[0].toLowerCase() === switchDomain;
  // 密封存储初始化端点永远不接收客户端材料。必须在任何 body parser 和认证
  // 之前识别并脱敏；否则畸形或超限 JSON 会在 Express 解析阶段提前失败，
  // 让请求内容绕过路由级保护。匹配语义与 Express 默认的大小写/尾斜杠一致。
  app.use((req, res, next) => {
    if (/^\/(?:login|connect-device|confirm-decision|preview-access|auth\/sso)\/?$/i.test(req.path)) res.setHeader('Referrer-Policy', 'no-referrer');
    if (/\/decision-confirmations(?:\/|$)/i.test(req.path)
        && normalizedPlanningPath(req.originalUrl)?.startsWith('/api/projects/:projectId/planning/decision-confirmations')) {
      res.locals.cdsSuppressRequestBodyLog = true;
      if (req.method === 'GET') res.locals.cdsSuppressActivity = true;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/api\/cds-system\/diagnostics\/(?:operation-hotspots|ops-trend|ops-events|ops-visits)\/?$/i.test(req.path)) {
      res.locals.cdsOperationHotspots = true;
    }
    if (res.locals.cdsOperationHotspots || /^\/api\/healing(?:\/|$)/i.test(req.path)
      || /^\/api\/(?:client-performance|cds-system\/diagnostics\/browser-evidence)\/?$/i.test(req.path)) {
      res.locals.cdsSuppressRequestBodyLog = true;
      res.locals.cdsSuppressRequestDetails = true;
      res.locals.cdsSkipHttpLog = true;
      res.locals.cdsSuppressActivity = true;
    }
    if (isOperatorTraffic(req.path) || isAccountCredentialRequest(req) || isSealedStorageRequest(req) || isDatabasePassCredentialRequest(req) || normalizedPrivateWorkspacePath(req.path) || /^\/api\/cluster\/identity\//i.test(req.path)) {
      (res.locals as { cdsSuppressRequestBodyLog?: boolean }).cdsSuppressRequestBodyLog = true;
      (res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails = true;
      (res.locals as { cdsSuppressActivity?: boolean }).cdsSuppressActivity = true;
    }
    // 在读请求体前开始，上传中断也能结算。只为白名单动作挂回调，独立于持久日志。
    if (!res.locals.cdsSuppressRequestDetails && !isSwitchHost(req)) {
      const finish = beginOperationRequest(req.method, req.path);
      if (finish) {
        res.once('finish', function (this: express.Response) { finish(this.statusCode); });
        res.once('close', finish);
      }
    }
    next();
  });
  app.use((req, res, next) => {
    const key = presentedAiAccessKey(req);
    const match = key?.startsWith('cdsp_') ? deps.stateService.findAgentKeyForAuth(key) : null;
    // A paired member forwards the original credential. The resolver authenticates
    // the member again and checks the actual method, resource and project.
    if (match && !match.memberPrincipalId && req.method === 'POST' && req.path === '/api/cluster/identity/resolve'
      && clusterIdentity.memberOf(req)) return next();
    if (match && !projectKeyAllowsRequest(req, match, deps.stateService)) {
      const error = match.memberPrincipalId ? 'device_key_scope'
        : match.projectAccess || (match.planningAccess && match.designAccess) ? 'project_key_scope'
        : match.designAccess ? 'design_key_scope' : 'planning_key_scope';
      res.status(403).set('Cache-Control', 'private, no-store').json({
        error, message: match.memberPrincipalId
          ? '当前设备尚未获准此操作。请让智能体核对项目协作范围，只申请缺少的权限。'
          : '当前项目凭据不含此操作。请让智能体核对原申请并按任务补齐所需范围，无需转发 Key。',
      });
      return;
    }
    if (match?.memberPrincipalId) {
      Object.assign(req, { cdsMemberDevice: { projectId: match.projectId, principalId: match.memberPrincipalId } });
    }
    next();
  });
  // `verify` is called with the raw buffer before body-parser parses it.
  // We stash the bytes on req.rawBody so the GitHub webhook route can
  // HMAC-verify the exact payload GitHub signed (re-serialized JSON
  // would produce a different hash and fail signature checks).
  // 全局 JSON body 解析器（默认上限 100kb）。以下路径例外，各自在路由内挂更大的解析器：
  //   - /api/reports：验收报告正文可达数 MB（HTML/Markdown 粘贴），路由自带 12mb 解析器
  //     （修复 PR #865 codex P2「大粘贴报告绕不过全局 JSON 解析器」）。
  //   - /api/bug-reports：快捷提 bug 允许 4 个 x 5MB 截图（base64 后更大），路由自带 16mb
  //     解析器；不跳过的话截图附件会在 body-parser 阶段就被全局 100kb 上限 413 掉，
  //     且响应是 HTML 不是 JSON，前端只能显示一段读不懂的报错。
  // rawBody 仅签名校验类路由（GitHub webhook）需要，上述两个路径都不需要。
  // 转发给 MAP 的模型请求路径。只认这两条终点，不用裸前缀——`/api/design-artifacts/` 下
  // 还有用户自己的接口，那些该照常解析。
  const isDesignRuntimeModelProxyPath = (requestPath: string): boolean =>
    requestPath.startsWith('/api/design-artifacts/runtime/')
    && (requestPath.endsWith('/llm/v1/chat/completions') || requestPath.endsWith('/llm/v1/responses'));

  const globalJsonParser = express.json({
    verify: (req, _res, buf) => {
      (req as { rawBody?: Buffer }).rawBody = buf;
    },
  });
  app.use((req, res, next) => {
    if (isSealedStorageRequest(req)) return next();
    if (isImprovementPath(req.path)) return next();
    if (normalizedPlanningPath(req.path) || normalizedDesignPath(req.path)) return next();
    if (req.path === '/api/reports' || req.path.startsWith('/api/reports/')) return next();
    if (req.path === '/api/code-reviews' || req.path.startsWith('/api/code-reviews/')) return next();
    if (req.path === '/api/bug-reports' || req.path.startsWith('/api/bug-reports/')) return next();
    //   - 分组保存（PUT /api/projects/:id/branch-groups）：整份分组整体重发，上限内的合法配置
    //     可达数百 KB，路由自带更大上限的解析器（routes/projects.ts BRANCH_GROUPS_BODY_LIMIT）。
    if (isBranchGroupsSaveRequest(req.method, req.path)) return next();
    // Only the submission route parses log recovery batches, after verifying the caller.
    if (isOperatorSubmission(req.method, req.path)) return next();
    //   - OpenDesign 运行时的模型代理：这条根本不是 CDS 自己的接口，是**转发**给 MAP 的
    //     请求体，CDS 没有任何理由去解析它。而它随对话增长——2026-09-20 实测第 14 次模型
    //     调用时撞上 100kb 上限，容器拿到一个 HTML 的 413（栈里是 raw-body），
    //     错误文案读起来像模型出错，实际是转发层把自己的解析上限套在了别人的请求上。
    if (isDesignRuntimeModelProxyPath(req.path)) return next();
    if (req.path === '/api/acceptance' || req.path.startsWith('/api/acceptance/')) return next();
    if (!res.locals.cdsSuppressRequestDetails) return globalJsonParser(req, res, next);
    return globalJsonParser(req, res, (error?: { status?: number }) => {
      if (!error) return next();
      const status = error.status === 413 || error.status === 415 ? error.status : 400;
      if (!res.headersSent && !res.destroyed) {
        res.status(status).set('Cache-Control', 'private, no-store').json({
          error: 'invalid_request_body', message: status === 413 ? '请求超过体积限制' : '请提交有效的 JSON 请求',
        });
      }
    });
  });

  const pendingReplayGate = internalPendingReplayAuth.middleware({
    coordinator: deps.branchOperationCoordinator,
    projectForBranch: (id) => { const branch = deps.stateService.getBranch(id); return branch ? branch.projectId || 'default' : undefined; },
  });
  // 无效的专用签名先拒绝，不能回落到 legacy 内部标记或用户会话。
  app.use(pendingReplayGate.gate);
  const lifecycleGate = lifecycleStopGate(deps.stateService);
  app.use(lifecycleGate.gate);

  // ── Liveness / readiness probe (public, no auth) ──
  // Used by:
  //   1. Dockerfile HEALTHCHECK
  //   2. Nginx upstream health check
  //   3. systemd WatchdogSec (future)
  //   4. Load balancer active health probes
  //   5. exec_cds.sh restart — post-start self-probe that fails the deploy
  //      if any user-facing route is broken (catches the "process is up but
  //      /project-list returns 404" class of regression).
  //
  // Returns 200 when ALL of these are healthy:
  //   - state file readable
  //   - Docker socket reachable
  //   - the React SPA can be served from `web/dist/index.html`. Legacy
  //     static pages are no longer a runtime fallback; if the React build is
  //     missing, user-facing dashboard routes should be considered unhealthy.
  //   - critical SPA routes are registered on the Express router (catches
  //     regressions where a refactor accidentally drops the route handler).
  //   - (optional, when ?probe=routes) internal HTTP probe of the listening
  //     port confirms each critical route returns 2xx or a 3xx redirect.
  //
  // Public failures remain opaque. Owners can inspect bounded failure reasons via main-thread diagnostics.
  // See doc/design.cds.resilience.md Phase 2 + .claude/rules/cds-first-verification.md.
  //
  const readiness = new ReadinessMonitor(deps.shell);
  app.get('/healthz', async (req, res) => {
    // Anonymous peer reachability only. This cannot assert branch ownership,
    // login, or permission to deploy. Never expose the diagnostic body here.
    if (req.query.probe === 'preview') {
      const ok = selfMaintenance.isHealthy();
      res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.status(ok ? 200 : 503).json({ ok });
      return;
    }
    // ?lightweight=1 跳过所有 shell + fs check,只回最轻的 200 ok,
    // 给监控/forwarder 探活用,避免 docker / fs 调用拖慢心跳。
    if (req.query.lightweight === '1') {
      res.json({
        ok: true,
        port: deps.config.masterPort,
      });
      return;
    }

    const checks: Record<string, { ok: boolean; detail?: string }> = {};
    let overallOk = true;
    // 纯判据不执行命令/取消/释放；公开check只给布尔，不暴露维护身份或assignment。
    checks.selfMaintenance = { ok: selfMaintenance.isHealthy() };
    if (!checks.selfMaintenance.ok) overallOk = false;

    // Check 1: state readable — plus 暴露 backing store kind 到 detail
    // 供"Mongo 模式是否真正生效"这类无认证诊断。不泄漏 URI/credentials。
    try {
      const state = deps.stateService.getState();
      const backing = deps.stateService.getBackingStore();
      checks.state = {
        ok: true,
        detail: `branches=${Object.keys(state.branches).length}, backend=${backing.kind}`,
      };
    } catch (err) {
      checks.state = { ok: false, detail: (err as Error).message };
      overallOk = false;
    }

    const acceptanceHealth = acceptanceTaskService.health();
    checks.acceptanceLeases = {
      ok: acceptanceHealth.ok,
      detail: acceptanceHealth.ok ? '单权威进程租约收敛正常' : '验收持久层或租约收敛未完成，请检查 /api/acceptance/health',
    };
    // 验收收敛是非核心后台状态；专属端点告警，不将整个控制面摘除。

    // Check 2: one read-only Docker version probe under the original 3s deadline.
    // The filesystem and loopback probes are independent. Wait for both before recording readiness.
    const dockerProbe = readiness.checkDocker();

    // Check 3: React SPA assets present — file-system level. Catches the
    // case where a self-update pulled new dashboard code without rebuilding,
    // or a docker volume mount points at the wrong path.
    const reactIndex = path.resolve(__dirname, '..', 'web', 'dist', 'index.html');
    const reactExists = fs.existsSync(reactIndex);
    checks.reactDist = reactExists
      ? { ok: true, detail: reactIndex }
      : { ok: false, detail: `missing ${reactIndex}` };
    if (!reactExists) {
      checks.spaServable = {
        ok: false,
        detail: 'React dist missing — dashboard routes will 404',
      };
      overallOk = false;
    } else {
      checks.spaServable = { ok: true };
    }

    // Check 4: critical SPA routes are registered on the Express router.
    // The React catch-all owns all non-API dashboard paths, so a wildcard
    // handler is enough to prove deep links can reach the SPA shell.
    const registeredPaths = collectRegisteredPaths(app);
    const missingRoutes = expectedSpaPaths.filter((p) => {
      // Either an exact match, or a wildcard ('*') is registered (the SPA fallback)
      return !registeredPaths.has(p) && !registeredPaths.has('*');
    });
    if (missingRoutes.length > 0) {
      checks.routesRegistered = {
        ok: false,
        detail: `missing handlers for ${missingRoutes.join(', ')} — installSpaFallback() may not have been called`,
      };
      overallOk = false;
    } else {
      checks.routesRegistered = {
        ok: true,
        detail: `${expectedSpaPaths.length}/${expectedSpaPaths.length} critical routes registered`,
      };
    }

    // Check 5: optional deep HTTP probe — exercise each critical route the
    // same way nginx does. Skipped by default (single /healthz roundtrip
    // should be cheap) but exec_cds.sh restart passes ?probe=routes to
    // catch middleware-order bugs and content-type regressions.
    let probed: RouteCheck[] | undefined;
    if (req.query.probe === 'routes' || req.query.probe === '1') {
      const port = deps.config.masterPort;
      probed = await Promise.all(
        expectedSpaPaths.map((p) => probeRouteHttp(port, p, routeTiming)),
      );
      const probeDetail: Record<string, { ok: boolean; status: number; contentType: string; detail?: string }> = {};
      let probeOk = true;
      for (const r of probed) {
        probeDetail[r.path] = {
          ok: r.ok,
          status: r.status,
          contentType: r.contentType,
          detail: r.detail,
        };
        if (!r.ok) probeOk = false;
      }
      checks.routesHttp = probeOk
        ? { ok: true, detail: `probed ${expectedSpaPaths.length} routes, all 2xx or 3xx` }
        : { ok: false, detail: JSON.stringify(probeDetail) };
      if (!probeOk) overallOk = false;
    }

    const docker = await dockerProbe;
    checks.docker = { ok: docker.ok, detail: docker.detail };
    if (!docker.ok) overallOk = false;

    // Check 6: 控制面压力（2026-09-08 宿主过载复盘）。宿主 load / 事件循环延迟 /
    // 构建闸门限流 / 探活停摆 / 容器 cgroup 归属 / webhook 噪声 / 审计熔断一次给全。
    // 只进 checks 与 pressure 字段，**不**翻转 ok：ok 表达「进程活着」，过载是 degraded。
    let pressure: ReturnType<typeof collectControlPlanePressure> | null = null;
    try {
      pressure = collectControlPlanePressure({
        eventLoop: getEventLoopLag(),
        buildGate: (() => {
          const g = buildGateStatus();
          return { active: g.active, queued: g.queued, max: g.max, load: g.load };
        })(),
        uptimeMonitor: deps.uptimeMonitor?.getCycleHealth() ?? null,
        workloadCgroup: getWorkloadCgroupStatus(),
        webhookNoise: getWebhookNoiseStats(),
        offhostAudit: deps.offhostAudit?.breakerState() ?? null,
      });
      checks.controlPlane = {
        ok: true,
        detail: pressure.warnings.length === 0
          ? `正常（load ${pressure.host.loadAvg1}/${pressure.host.cores} 核，事件循环 p99 ${pressure.eventLoop.current.p99Ms}ms）`
          : pressure.warnings.map((w) => `[${w.level}] ${w.message}`).join(' · '),
      };
    } catch (err) {
      checks.controlPlane = { ok: true, detail: `压力快照失败: ${(err as Error).message}` };
    }

    const coverHealth = designBoardsRef?.getCoverHealth();
    if (coverHealth && (coverHealth.totalFailures > 0 || coverHealth.totalSuccesses > 0)) {
      checks.designBoardCover = {
        ok: !coverHealth.degraded,
        detail: coverHealth.degraded
          ? `草稿封面渲染连续失败 ${coverHealth.consecutiveFailures} 次（最近 ${coverHealth.lastFailureBoardId ?? '-'}：${coverHealth.lastFailureReason ?? 'unknown'}）`
          : `正常（成功 ${coverHealth.totalSuccesses} / 失败 ${coverHealth.totalFailures}）`,
      };
    }

    readiness.record(checks, docker, overallOk, probed);
    // 仅无代理转发标识的真实 loopback 启动深探保留故障诊断，公网不能用转发头冒充。
    const localStartupProbe = req.query.probe === 'routes'
      && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
      && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
    if (localStartupProbe && overallOk && deps.onLocalDashboardReady) {
      res.once('finish', deps.onLocalDashboardReady);
    }
    if (process.env.CDS_PUBLIC_HEALTH_DETAILS !== '1' && !localStartupProbe) {
      res.status(overallOk ? 200 : 503).json({ ok: overallOk, port: deps.config.masterPort });
      return;
    }
    res.status(overallOk ? 200 : 503).json({
      ok: overallOk,
      degraded: Boolean(pressure?.degraded || !acceptanceHealth.ok || coverHealth?.degraded),
      checks,
      pressure,
      timestamp: new Date().toISOString(),
    });
  });

  // ── Host stats (public, no auth) — real-time host memory + CPU ──
  //
  // Used by the Dashboard footer widget for a "pulse" display of the machine
  // beneath CDS. Separate from /api/branches `capacity` field which only
  // knows container count, not host memory/CPU load.
  //
  // Returned fields:
  //   mem.totalMB       — os.totalmem() / 1024 / 1024
  //   mem.freeMB        — os.freemem() / 1024 / 1024 (NOT "available" — kernel-specific)
  //   mem.usedPercent   — (total - free) / total × 100
  //   cpu.cores         — os.cpus().length
  //   cpu.loadAvg1      — 1-minute load average (unix only; 0 on Windows)
  //   cpu.loadPercent   — loadAvg1 / cores × 100 (rough "how busy is the CPU")
  //   uptimeSeconds     — os.uptime()
  //
  // Polled by the frontend every 5s. Cheap enough to not need caching.
  // See doc/design.cds.resilience.md §八.
  app.get('/api/host-stats', (_req, res) => {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const usedBytes = totalBytes - freeBytes;
    const totalMB = Math.round(totalBytes / (1024 * 1024));
    const freeMB = Math.round(freeBytes / (1024 * 1024));
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;

    const cores = os.cpus().length || 1;
    const loadAvg = os.loadavg(); // [1m, 5m, 15m] — 0 on Windows
    const loadPercent = Math.round((loadAvg[0] / cores) * 100);

    res.json({
      mem: {
        totalMB,
        freeMB,
        usedPercent,
      },
      cpu: {
        cores,
        loadAvg1: Number(loadAvg[0].toFixed(2)),
        loadAvg5: Number(loadAvg[1].toFixed(2)),
        loadAvg15: Number(loadAvg[2].toFixed(2)),
        loadPercent,
      },
      uptimeSeconds: Math.round(os.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  const recordIncident = createApiIncidentRecorder(deps.serverEventLogStore, Date.now, observations?.http);
  // Assign a request id before auth so 401/403/400 responses are also
  // traceable from browser Network details and systemd logs.
  app.use('/api', (req, res, next) => {
    const suppressRequestDetails = Boolean(
      (res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails,
    );
    const existing = suppressRequestDetails
      ? ''
      : String(req.headers['x-cds-request-id'] || '').trim();
    const requestId = existing || createRequestId();
    (req as any).cdsRequestId = requestId;
    res.locals.cdsRequestId = requestId;
    if (!res.getHeader('X-CDS-Request-Id')) {
      res.setHeader('X-CDS-Request-Id', requestId);
    }
    if (!res.getHeader('X-Cds-Cli-Latest')) {
      const latestCdsCliVersion = readBundledCdsCliVersion(deps.config.repoRoot);
      if (latestCdsCliVersion) {
        res.setHeader('X-Cds-Cli-Latest', latestCdsCliVersion);
      }
    }
    res.once('finish', () => {
      recordIncident(req, res);
      if (res.statusCode < 400) return;
      if ((res.locals as { cdsActivityLogged?: boolean }).cdsActivityLogged) return;
      // eslint-disable-next-line no-console
      console.warn('[api] request failed before activity middleware', {
        requestId,
        method: req.method,
        path: requestPathForLogs(req, res),
        status: res.statusCode,
        remoteAddr: suppressRequestDetails
          ? undefined
          : (req.headers['cf-connecting-ip'] as string)
            || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
            || req.ip
            || req.socket?.remoteAddress,
        referer: suppressRequestDetails
          ? undefined
          : redactHostedSitePreviewLog(String(req.headers['referer'] || req.headers['origin'] || '')) || undefined,
        userAgent: suppressRequestDetails
          ? undefined
          : req.headers['user-agent'],
      });
    });
    next();
  });

  // Persistent HTTP log for master/dashboard requests. This intentionally
  // writes one Mongo document per request, never an array inside cds_state.
  const controlTraffic = new ControlTraffic();
  app.use((req, res, next) => {
    // 诊断轮询不应进入它所观察的活跃请求、响应采集与落盘流程。
    if (res.locals.cdsOperationHotspots) return next();
    const suppressRequestDetails = Boolean(
      (res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails,
    );
    const requestId =
      (req as any).cdsRequestId
      || (suppressRequestDetails ? '' : String(req.headers['x-cds-request-id'] || '').trim())
      || createRequestId();
    (req as any).cdsRequestId = requestId;
    res.locals.cdsRequestId = requestId;
    if (!res.getHeader('X-CDS-Request-Id')) {
      res.setHeader('X-CDS-Request-Id', requestId);
    }

    const start = Date.now();
    const requestKind = classifyHttpRequestKind({
      layer: 'master',
      method: req.method || 'GET',
      path: requestPathForLogs(req, res),
      headers: req.headers,
    });
    const isStream = requestKind === 'sse';
    controlTraffic.open(isStream);
    let counted = false;
    const activeRequestId = deps.httpLogStore?.beginActive?.({
      layer: 'master',
      requestKind,
      requestId,
      method: req.method || 'GET',
      protocol: suppressRequestDetails
        ? undefined
        : String(req.headers['x-forwarded-proto'] || req.protocol || '').split(',')[0] || undefined,
      host: suppressRequestDetails ? undefined : String(req.headers.host || ''),
      path: requestPathForLogs(req, res),
      remoteAddr: suppressRequestDetails ? undefined : getRemoteAddr(req),
      request: {
        headers: requestHeadersForLogs(req, res),
      },
    });
    let activeCompleted = false;
    let activeCleanupTimer: ReturnType<typeof setTimeout> | null = null;
    const completeActiveRequest = () => {
      if (activeCompleted || !activeRequestId) return;
      activeCompleted = true;
      if (activeCleanupTimer) {
        clearTimeout(activeCleanupTimer);
        activeCleanupTimer = null;
      }
      deps.httpLogStore?.completeActive?.(activeRequestId);
    };
    const scheduleActiveCleanup = () => {
      if (!counted) { counted = true; controlTraffic.close(isStream); }
      if (activeCompleted || !activeRequestId || activeCleanupTimer) return;
      activeCleanupTimer = setTimeout(completeActiveRequest, 60_000);
      activeCleanupTimer.unref?.();
    };
    const hostedIdentityTraffic = isHostedIdentityTraffic(req.originalUrl || req.url);
    const suppressPreviewBody = hostedIdentityTraffic || isOperatorTraffic(req.path) || isAccountCredentialRequest(req) || isDatabasePassCredentialRequest(req) || !!normalizedPrivateWorkspacePath(req.path)
      || /^\/api\/cluster\/identity\//i.test(req.path)
      || [req.originalUrl, req.url].some((value) => isHostedSitePreviewRequest(value || '/'));
    const requestCapture = createBodyCapture(suppressPreviewBody ? 0 : undefined, req.headers['content-type']);
    // Observe bytes without subscribing to `data`: a data listener starts the
    // request flowing before async authentication finishes, draining uploads
    // before the route's parser/pipe is ready. Like the response wrappers below,
    // this leaves stream consumption and backpressure with the actual reader.
    const origRequestEmit = req.emit;
    req.emit = function (event: string | symbol, ...args: any[]): boolean {
      if (event === 'data') requestCapture.onChunk(args[0]);
      return origRequestEmit.call(this, event, ...args);
    };
    const responseCapture = createBodyCapture(suppressPreviewBody ? 0 : undefined);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    (res as any).write = function (chunk: unknown, ...args: unknown[]) {
      if (chunk != null) responseCapture.onChunk(chunk as Buffer | string);
      return origWrite(chunk as never, ...(args as never[]));
    };
    (res as any).end = function (chunk?: unknown, ...args: unknown[]) {
      if (chunk != null) responseCapture.onChunk(chunk as Buffer | string);
      if (!res.headersSent) {
        const dur = Math.max(0, Date.now() - start);
        const existing = res.getHeader('Server-Timing');
        const value = `app;dur=${dur}`;
        res.setHeader('Server-Timing', existing ? `${existing}, ${value}` : value);
      }
      return origEnd(chunk as never, ...(args as never[]));
    };

    res.once('finish', () => {
      if (!counted) { counted = true; controlTraffic.close(isStream, res.statusCode); }
      completeActiveRequest();
      // 路由可声明本次请求不值得落 HTTP 日志（2026-09-08：webhook CI 噪声廉价 ack，
      // 每条都写 Mongo 是宿主过载的一部分）。active 表照常收尾。
      if (res.locals.cdsSkipHttpLog === true) return;
      const status = res.statusCode || 0;
      const capturedReqBody = requestCapture.snapshot(req.headers['content-type']);
      const parsedReqBody = suppressPreviewBody ? {} : bodyPreviewFromUnknown(req.body, req.headers['content-type']);
      const suppressRequestBodyLog = Boolean(
        (res.locals as { cdsSuppressRequestBodyLog?: boolean }).cdsSuppressRequestBodyLog,
      );
      const reqBody = selectRequestBodyForHttpLog(
        capturedReqBody,
        parsedReqBody,
        suppressRequestBodyLog || suppressPreviewBody,
      );
      const responseHeaders = redactHeaders(res.getHeaders() as Record<string, unknown>);
      if (responseHeaders && normalizedPreviewAccessPath(req.originalUrl || req.path)) delete responseHeaders.location;
      if (responseHeaders?.location?.includes('/api/cluster/identity/callback?')) responseHeaders.location = responseHeaders.location.split('?')[0];
      if (hostedIdentityTraffic && responseHeaders?.location) responseHeaders.location = responseHeaders.location.split('?')[0];
      const respBody = responseCapture.snapshot(res.getHeader('content-type'));
      deps.httpLogStore?.record({
        layer: 'master',
        requestKind,
        requestId,
        method: req.method || 'GET',
        protocol: suppressRequestDetails
          ? undefined
          : String(req.headers['x-forwarded-proto'] || req.protocol || '').split(',')[0] || undefined,
        host: suppressRequestDetails ? undefined : String(req.headers.host || ''),
        path: requestPathForLogs(req, res),
        status,
        durationMs: Date.now() - start,
        outcome: status >= 500 ? 'server-error' : status >= 400 ? 'client-error' : 'ok',
        remoteAddr: suppressRequestDetails
          ? undefined
          : (req.headers['cf-connecting-ip'] as string)
            || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim()
            || req.ip
            || req.socket?.remoteAddress,
        request: {
          headers: requestHeadersForLogs(req, res),
          ...reqBody,
        },
        response: {
          headers: responseHeaders,
          ...omitHostedSitePreviewBody(respBody, suppressPreviewBody),
        },
      });
    });
    res.once('close', scheduleActiveCleanup);
    next();
  });

  app.post('/api/client-events', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const type = shortText(body.type, 80) || 'client-event';
    const message = shortText(body.message) || 'CDS dashboard client event';
    const pathValue = shortText(body.path, 300);
    deps.serverEventLogStore?.record({
      category: 'system',
      severity: type === 'render-error' ? 'error' : 'warn',
      source: 'dashboard-client',
      action: `app.frontend.${type}`,
      message,
      requestId: (res.locals as { cdsRequestId?: string }).cdsRequestId || (req as any).cdsRequestId || null,
      error: {
        message,
      },
      details: {
        path: pathValue,
        userAgent: shortText(body.userAgent, 300),
        timestamp: shortText(body.timestamp, 80),
        stack: shortText(body.stack, 3000),
        componentStack: shortText(body.componentStack, 3000),
      },
    });
    res.status(202).json({ ok: true });
  });

  // ── Switch domain middleware (before auth) ──
  if (switchDomain) {
    app.use((req, res, next) => {
      if (isSwitchHost(req)) {
        deps.proxyService.handleSwitchFromExpress(req, res);
        return;
      }
      next();
    });
  }

  // ── Auth middleware ──
  //
  // CDS_AUTH_MODE selects the authentication strategy:
  //   - 'disabled' (default): no auth, dashboard open to anyone
  //   - 'basic':    legacy CDS_USERNAME/CDS_PASSWORD cookie auth
  //   - 'github':   GitHub OAuth via /api/auth/github/* routes (P2)
  //
  // Backward compatibility: if CDS_AUTH_MODE is unset and the legacy
  // CDS_USERNAME + CDS_PASSWORD env vars are present, default to 'basic'
  // so existing deployments keep working without an explicit toggle.
  // See doc/design.cds.multi-project.md section 七.
  const cdsUser = process.env.CDS_USERNAME;
  let cdsPass = process.env.CDS_PASSWORD;
  let basicSessionGeneration = process.env.CDS_BASIC_SESSION_GENERATION || '';
  const browserPassword = () => basicSessionGeneration ? `${cdsPass}\0${basicSessionGeneration}` : cdsPass!;
  const rawAuthMode = (process.env.CDS_AUTH_MODE || '').toLowerCase();
  const authMode: 'disabled' | 'basic' | 'github' =
    rawAuthMode === 'github' ? 'github' :
    rawAuthMode === 'basic' ? 'basic' :
    rawAuthMode === 'disabled' ? 'disabled' :
    (cdsUser && cdsPass) ? 'basic' : 'disabled';
  const authEnabled = authMode === 'basic';
  let validToken = authEnabled ? makeToken(cdsUser!, cdsPass!) : '';
  const basicEnvFilePath = authEnabled ? defaultEnvFilePath() : null;
  const publicBaseUrl =
    configuredPublicBaseUrl || `http://localhost:${deps.config.masterPort}`;
  const cookieSecure = publicBaseUrl.startsWith('https://') || hostSessionCookies;
  const monitorAccess = readerSettings();
  if (monitorAccess) app.post(['/api/login', '/api/logout', '/api/auth/login', '/api/auth/logout',
    '/api/auth/sso/logout', '/api/auth/passkeys/logout-everywhere'], (req, res, next) => {
    void forgetPermit(req, res, monitorAccess).then(() => next(), next);
  });
  const browserCookieOptions = { cookieSecure, hostSessionCookies };
  // 登录有效期策略（全系统 7 天，用后自动延长）——GitHub / 本地密码会话与 ticket SSO 会话
  // 必须共用同一份，否则 SSO 这条真实登录路径会悄悄短命，用户在同一个 CDS 里体验不一致。
  const sessionTtlDays = Math.min(90, Math.max(1, Number(process.env.CDS_SESSION_TTL_DAYS) || 7));
  const sessionTtlMs = sessionTtlDays * 24 * 60 * 60 * 1000;
  // Persisted local users are an authentication capability, not a GitHub-only
  // feature. Both basic and github modes load the same store/service; GitHub
  // merely contributes an additional login provider when configured.
  const localUserManagementEnabled = authMode === 'basic' || authMode === 'github';
  const allowedOrgs = (process.env.CDS_ALLOWED_ORGS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const authStore: AuthStore | null = localUserManagementEnabled
    ? (deps.authStore ?? new MemoryAuthStore())
    : null;
  let githubClient: GitHubOAuthClient | null = null;
  if (authMode === 'github') {
    const ghClientId = process.env.CDS_GITHUB_CLIENT_ID;
    const ghClientSecret = process.env.CDS_GITHUB_CLIENT_SECRET;
    if (!ghClientId || !ghClientSecret) {
      throw new Error(
        'CDS_AUTH_MODE=github requires CDS_GITHUB_CLIENT_ID and CDS_GITHUB_CLIENT_SECRET to be set',
      );
    }
    githubClient = new GitHubOAuthClient({ clientId: ghClientId, clientSecret: ghClientSecret });
  }
  const authService = authStore
    ? new AuthService({
        store: authStore,
        github: githubClient,
        config: { allowedOrgs, sessionTtlMs },
      })
    : null;
  if (authService) app.locals.cdsAuthService = authService;
  const systemAccount = authEnabled && cdsUser ? legacyAuthUser(cdsUser, 'basic') : undefined;
  const systemProofCookieName = sessionCookieName('cds_system_session_proof', hostSessionCookies);
  const systemProofCookie = (token: string, ttl: number) => `${systemProofCookieName}=${token}; Path=/; Max-Age=${Math.max(0, Math.floor(ttl / 1000))}; SameSite=Lax; HttpOnly${cookieSecure ? '; Secure' : ''}`;
  const systemBrowserProof = (req: express.Request) => readBrowserCookie(req.headers.cookie, systemProofCookieName);
  const rememberSystemBrowser = async (req: express.Request, fresh = false): Promise<string[] | undefined> => {
    if (!authService || !systemAccount) return undefined;
    // Proof is only recorded after the legacy password or existing login was verified.
    const revision = basicSessionGeneration || undefined;
    try {
      const filtered = systemBrowserProof(req);
      const session = await authService.rememberSystemBrowser(systemAccount.id, revision, fresh ? undefined : filtered, {
        userAgent: (req.get('user-agent') || '').slice(0, 384) || null,
        ipAddress: getRemoteAddr(req) ?? null,
      });
      if ((basicSessionGeneration || undefined) !== revision) return undefined;
      return [systemProofCookie(session.token, Date.parse(session.expiresAt) - Date.now()),
        buildAccountSignoutCookie(session, cookieSecure, hostSessionCookies)];
    } catch {
      return undefined;
    }
  };
  const accountRecovery = authService ? createAccountRecoveryRouters(authService) : null;
  const accountProviders: Partial<Record<'github' | 'google', AccountOAuthDriver>> = {};
  if (authService && !isPreviewInstance()) {
    const githubId = process.env.CDS_ACCOUNT_GITHUB_CLIENT_ID;
    const githubSecret = process.env.CDS_ACCOUNT_GITHUB_CLIENT_SECRET;
    if (githubId && githubSecret) {
      accountProviders.github = githubAccountOAuth(new GitHubOAuthClient({ clientId: githubId, clientSecret: githubSecret }), allowedOrgs);
    }
    const googleId = process.env.CDS_GOOGLE_CLIENT_ID;
    const googleSecret = process.env.CDS_GOOGLE_CLIENT_SECRET;
    if (googleId && googleSecret) accountProviders.google = googleAccountOAuth(googleId, googleSecret);
  }
  const previewAccessStore: ProjectRevisionStore<PreviewAccessCommit> = planningMongoUri
    ? new MongoProjectRevisionStore(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db', 'cds_preview_access_requests')
    : new FileProjectRevisionStore(path.join(workspaceStateDirectory, 'preview-access'));
  let lookupPlanningPreview: (projectId: string, number: number) => Promise<PlanningPullRequestPreview | undefined>
    = async () => undefined;
  let lookupPreviewDecision: (client: PreviewAccessClient) => Promise<string | undefined> = async () => undefined;
  const activeProjectMember = (user: CdsUser, projectId: string): boolean => {
    const state = deps.stateService;
    const principal = humanPrincipalId(user.id);
    return user.status === 'active' && !isSystemAdministrator(user) && !isHumanProjectGrantUpdatePending(state, principal)
      && state.getPrincipal(principal)?.status === 'active' && hasActiveGrant(state.getProjectGrants(), principal, projectId);
  };
  const projectMemberDirectory = async (projectId: string) => {
    const members = await authService?.listUsers() ?? [];
    return members.filter(user => activeProjectMember(user, projectId));
  };
  const previewAccess = new PlanningPreviewAccess({
    store: previewAccessStore,
    hosted: host => isPreviewInstance() || clusterIdentity.getConfig()?.role === 'member'
      ? undefined : resolvePanelSso()?.previewAccessTarget(host),
    approver: async (projectId, userId) => {
      const user = await authService?.findUserById(userId);
      if (!user || !activeProjectMember(user, projectId)) return undefined;
      const username = user.username || user.githubLogin;
      return { id: user.id, username, name: user.name || username, owner: false };
    },
    resolve: async (clientId) => {
      if (isPreviewInstance() || clusterIdentity.getConfig()?.role === 'member') return undefined;
      const state = deps.stateService;
      const candidates = state.getAllBranches().filter(branch => !branch.deleting && !branch.archive && !branch.mirror
        && branch.githubPrNumber && state.getCustomEnvScope(branch.id).CDS_PREVIEW_SSO_CLIENT_ID === clientId);
      if (candidates.length !== 1) return undefined;
      const branch = candidates[0], project = state.getProject(branch.projectId || 'default');
      if (!project || project.mirror || branch.branch === state.getDefaultBranchFor(project.id)) return undefined;
      const pullRequest = branch.githubPrNumber!;
      const preview = await lookupPlanningPreview(project.id, pullRequest);
      if (!preview?.url || !preview.path || !preview.commit || preview.status !== 'ready' || preview.branchId !== branch.id) return undefined;
      const url = new URL(preview.url);
      // A host-wide preview session must not spill into another service on a shared host.
      if (url.pathname !== '/' || url.search || url.hash || (url.protocol !== 'https:'
        && !['localhost','127.0.0.1'].includes(url.hostname))) return undefined;
      const settings = resolvePreviewClientSettings(state.getCustomEnvScope(branch.id), url, publicBaseUrl);
      if (!settings) return undefined;
      return { ...settings, projectId: project.id, branchId: branch.id, commit: preview.commit,
        projectName: project.aliasName || project.name, branchName: branch.branch, pullRequest, origin: url.origin, path: preview.path };
    },
    allowed: async (person, projectId) => {
      const state = deps.stateService;
      const project = state.getProject(projectId);
      if (!project || project.id !== projectId || project.mirror) return false;
      if (person.owner && authMode === 'basic' && cdsUser && person.id === `basic:${cdsUser}`) return true;
      const user = await authService?.findUserById(person.id);
      if (!user || user.status !== 'active') return false;
      if (isSystemAdministrator(user)) return true;
      const principal = humanPrincipalId(user.id);
      return !isHumanProjectGrantUpdatePending(state, principal) && state.getPrincipal(principal)?.status === 'active'
        && hasActiveGrant(state.getProjectGrants(), principal, projectId);
    },
  });
  if (!isPreviewInstance()) app.use(createPreviewTokenRouter(previewAccess));
  const ticketSsoStateStore = new TicketSsoStateStore();
  const ticketSsoSessionStore = new TicketSsoSessionStore(sessionTtlMs);
  const resolveSsoConfig = () => resolveTicketSsoConfig(deps.stateService);

  // Central identity management runs before every local authentication provider.
  // A member cannot issue or accept a separate set of credentials.
  app.use((req, res, next) => {
    const pathname = req.path.replace(/\/+$/, '').toLowerCase();
    if (pathname === CDS_MAP_CONNECTION_PATH || pathname.startsWith(CDS_MAP_CONNECTION_PATH + '/')) {
      res.locals.cdsSuppressRequestBodyLog = true;
      res.locals.cdsSuppressRequestDetails = true;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    if (pathname !== CLUSTER_MAP_CONNECTION_PATH && !pathname.startsWith(CLUSTER_MAP_CONNECTION_PATH + '/')) {
      next(); return;
    }
    res.locals.cdsSuppressRequestBodyLog = true;
    res.locals.cdsSuppressRequestDetails = true;
    res.setHeader('Cache-Control', 'no-store');
    if (!clusterIdentity.memberOf(req)) {
      res.status(401).json({ error: 'cluster_member_rejected' }); return;
    }
    const path = authorityMapConnectionPath(req.method, pathname);
    if (!path) { res.status(404).json({ error: 'cluster_map_connection_route_not_found' }); return; }
    res.setHeader(CLUSTER_MAP_CONNECTION_PROTOCOL, '1');
    req.url = path;
    next();
  });
  app.use((req, res, next) => { void clusterIdentity.middleware(req, res, next).catch(next); });

  const acceptingHostSessions = () => hostSessionCookies && Boolean(authService) && clusterIdentity.getConfig()?.role !== 'member';
  const acceptingPasskeys = () => Boolean(authStore?.passkeys) && acceptingHostSessions();
  const passkeysEnabled = (req: express.Request) => acceptingPasskeys() && req.get('host')?.toLowerCase() === passkeyOrigin?.host;
  if (hostSessionCookies && passkeyOrigin && authService && authStore?.passkeys) {
    app.use('/api', createPasskeyRouter({
      origin: passkeyOrigin, auth: authService, store: authStore.passkeys,
      enabled: acceptingPasskeys, ownerVerificationOnly: !dashboardPasskeys,
    }));
    app.use((req, res, next) => {
      if (!dashboardPasskeys || !acceptingPasskeys() || !requiresSensitivePasskey(req.method, req.path)) { next(); return; }
      const token = readAuthCookie(req.get('cookie'), sessionCookieName(GH_SESSION_COOKIE, true));
      void authService.validateSession(token, { renew: false }).then(verified => {
        if (verified && !isRecentAuthentication(verified.session, true)) {
          res.status(403).json({ error: '该操作需要重新验证。请在 CDS 用户菜单用通行密钥重新验证后再重试。', code: 'passkey_verification_required' });
          return;
        }
        next();
      }).catch(next);
    });
  }

  if (hostedSiteLogin && hostSessionCookies && passkeyOrigin && authService && authStore?.oidcArtifacts) {
    const sso = new HostedSso(passkeyOrigin, deps.stateService, authService,
      host => deps.getPublishedRoutes?.(host) ?? [], authStore.oidcArtifacts, deps.config.previewDomain || deps.config.rootDomains?.[0]);
    resolvePanelSso = () => acceptingHostSessions() ? sso : undefined;
    app.use('/api', createHostedSsoRouter({
      sso, auth: authService, state: deps.stateService, accepting: acceptingHostSessions, oidcStore: authStore.oidcArtifacts,
      repoRoot: deps.config.repoRoot,
      bindingAudit: deps.serverEventLogStore,
      hasSystemSession: req => authEnabled && verifyHumanSessionToken(
        readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies)),
        cdsUser!, browserPassword(), sessionTtlMs,
      ),
    }));
  } else {
    app.get('/api/hosted-sso/panel/status', (_req, res) => {
      res.set('Cache-Control', 'no-store').json({ enabled: false });
    });
  }

  // Provider-neutral ticket SSO. Public routes are mounted before either
  // legacy-basic or GitHub gates so an anonymous browser can start/exchange
  // the one-time code. The resulting session is accepted alongside password
  // login; CDS never branches on whether the provider is MAP or another portal.
  app.use(
    '/api',
    createTicketSsoPublicRouter({
      resolveConfig: resolveSsoConfig,
      publicBaseUrl,
      ...browserCookieOptions,
      stateStore: ticketSsoStateStore,
      sessionStore: ticketSsoSessionStore,
      logoutGithubSession: async (token) => {
        const authService = app.locals.cdsAuthService as AuthService | undefined;
        if (authService) await authService.logout(token);
      },
    }),
  );
  app.use((req, res, next) => {
    if (clusterIdentity.getConfig()?.role === 'member') { next(); return; }
    const ssoSession = ticketSsoSession(req, ticketSsoSessionStore, hostSessionCookies);
    const identity = ssoSession?.identity ?? null;
    if (identity && ssoSession) {
      const now = new Date().toISOString();
      const expiresAt = ssoSession.expiresAt.toISOString();
      // 滑动续期后必须重发 cookie，否则服务端窗口推后了、浏览器那份仍在原时间点死掉。
      if (ssoSession.renewed) {
        const ssoToken = readBrowserCookie(req.headers.cookie, sessionCookieName(TICKET_SSO_COOKIE, hostSessionCookies));
        if (ssoToken) {
          res.setHeader(
            'Set-Cookie',
            buildTicketSsoSessionCookie(ssoToken, ssoSession.expiresAt, cookieSecure, hostSessionCookies),
          );
        }
      }
      const request = req as typeof req & {
        cdsSsoIdentity?: typeof identity;
        _cdsCookieAuth?: boolean;
        cdsUser?: Record<string, unknown>;
        cdsSession?: {
          id: string;
          token: string;
          userId: string;
          createdAt: string;
          expiresAt: string;
          lastSeenAt: string;
          orgsCheckedAt: string;
          userAgent: string | null;
          ipAddress: string | null;
        };
      };
      const userId = `sso:${identity.subject}`;
      request.cdsSsoIdentity = identity;
      request._cdsCookieAuth = true;
      request.cdsUser = {
        ...legacyAuthUser(identity.username, 'disabled'),
        id: userId,
        authProvider: 'sso',
        name: identity.displayName,
        email: identity.email ?? null,
        isSystemOwner: false,
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      };
      request.cdsSession = {
        id: userId,
        token: '',
        userId,
        createdAt: now,
        expiresAt,
        lastSeenAt: now,
        orgsCheckedAt: now,
        userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
        ipAddress: req.ip || null,
      };
    }
    next();
  });

  app.post('/api/cluster/identity/resolve', clusterIdentityResolver({
    clusterIdentity, currentState: () => deps.stateService, authService, disabled: authMode === 'disabled',
    cookieSecure, hostSessionCookies, sessionTtlMs,
    legacy: authEnabled ? { username: cdsUser!, password: browserPassword, token: () => validToken } : undefined,
  }));
  app.post('/api/cluster/identity/exchange', (req, res) => {
    res.locals.cdsSuppressRequestBodyLog = true;
    clusterIdentity.exchange(req, res);
  });
  const memberVersions = new MemberVersionDispatch();
  app.use((req, res, next) => {
    if (req.get(versionDispatchHeader)) {
      const caller = memberVersions.consume(req, clusterIdentity.getConfig());
      if (!caller) { res.sendStatus(403); return; }
      void clusterIdentity.authenticate(req, res, caller).then(handled => { if (!handled) next(); }).catch(next);
      return;
    }
    if (serveMemberWidget(req, res, clusterIdentity, deps.stateService, deploymentRunService, deps.getPublishedRoutes, memberAlternate)) return;
    // Only a replay matched by the process-local operation gate has already been admitted.
    if (clusterIdentity.getConfig()?.role !== 'member'
      || pendingReplayGate.isTrusted(req)
      || isPublicAccessRequestRoute(req.method, req.path)
      || req.path === '/' || req.path === '/healthz' || req.path === '/api/instance-mode'
      || /\.(?:css|js|ico|png|svg|woff2?|map)$/i.test(req.path)
      || req.path.startsWith('/api/peer-sync/') && !req.path.startsWith('/api/peer-sync/admin/')) { next(); return; }
    void clusterIdentity.authenticate(req, res).then(handled => { if (!handled) next(); }).catch(next);
  });

  app.get('/api/auth/sign-in-notice', async (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const token = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
      const browserProof = readBrowserCookie(req.headers.cookie, sessionCookieName(ACCOUNT_SIGNOUT_PROOF_COOKIE, hostSessionCookies));
      const event = await authService?.signInNotice(token ?? null, browserProof);
      const systemEvent = !event && systemAccount
        ? await authService?.systemSignInNotice(systemAccount.id, basicSessionGeneration || undefined, systemBrowserProof(req), browserProof) : null;
      res.json({ notice: event ?? systemEvent ?? null });
    } catch (error) { next(error); }
  });
  if (authService) app.use('/api', createAccountIdentitiesRouter({
    authService, providers: accountProviders, legacyGithubEnabled: authMode === 'github', publicBaseUrl, ...browserCookieOptions,
  }));
  if (accountRecovery) app.use('/api', accountRecovery.publicRouter);

  app.get('/api/auth/public-status', (req, res) => {
    const ssoConfig = resolveSsoConfig();
    const sso = publicTicketSsoConfig(ssoConfig);
    const publicMode = authMode === 'disabled' && sso.enabled ? 'sso' : authMode;
    const preview = isPreviewInstance() || sso.providerId === 'cds-preview' ? {
      project: shortText(process.env.CDS_PREVIEW_PUBLIC_PROJECT, 120),
      branch: shortText(process.env.CDS_PREVIEW_PUBLIC_BRANCH, 120),
      pullRequest: /^[1-9]\d{0,9}$/.test(process.env.CDS_PREVIEW_PUBLIC_PR ?? '') ? Number(process.env.CDS_PREVIEW_PUBLIC_PR) : undefined,
      policyUrl: sso.enabled ? previewPolicyReturnUrl(ssoConfig) : undefined,
    } : undefined;
    res.json({
      mode: publicMode,
      enabled: authMode !== 'disabled' || sso.enabled,
      loginMethods: {
        github: authMode === 'github' || Boolean(accountProviders.github),
        local: authMode === 'basic' || authMode === 'github',
        sso: sso.enabled,
        ...(dashboardPasskeys && passkeysEnabled(req) ? { passkey: true } : {}),
      },
      accountProviders: { github: Boolean(accountProviders.github), google: Boolean(accountProviders.google) },
      capabilities: {
        userManagement: localUserManagementEnabled,
        userActivity: localUserManagementEnabled,
        durableUsers: Boolean(authStore && !(authStore instanceof MemoryAuthStore)),
      },
      sso,
      preview,
    });
  });

  // ── 实例模式（公开，登录前后都可读）──
  // 预览实例（CDS 托管 CDS）时前端据此渲染顶部提示，避免用户把演示实例当生产。
  app.get('/api/instance-mode', (_req, res) => {
    // mirror：预览实例装入的父实例镜像摘要（采集时刻 / 来源 / 条数），生产实例恒为 null。
    res.json({ previewInstance: isPreviewInstance(), mirror: isPreviewInstance() ? loadedPreviewMirrorSummary() : null });
  });

  // ── AI pairing endpoints (before auth, some are public) ──
  // POST /api/ai/request-access — AI agent requests pairing (public)
  app.post('/api/ai/request-access', (req, res) => {
    const { agentName, purpose } = req.body || {};
    if (!agentName) { res.status(400).json({ error: 'agentName is required' }); return; }

    const id = crypto.randomBytes(8).toString('hex');
    const request: AiPairingRequest = {
      id,
      agentName: String(agentName).slice(0, 100),
      purpose: String(purpose || '').slice(0, 500),
      createdAt: new Date().toISOString(),
      ip: (req.headers['cf-connecting-ip'] as string) ||
          (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
          (req.headers['x-real-ip'] as string) ||
          req.ip || req.socket.remoteAddress || 'unknown',
    };
    pendingAiRequests.set(id, request);

    // Notify dashboard via SSE
    broadcastAiPairing('new-request', request);
    console.log(`  [AI Pairing] New request: ${agentName} (${id})`);

    // Auto-expire after 5 minutes if not approved
    setTimeout(() => {
      if (pendingAiRequests.has(id)) {
        pendingAiRequests.delete(id);
        broadcastAiPairing('request-expired', { id });
      }
    }, 5 * 60 * 1000);

    res.json({ requestId: id, message: '配对请求已发送，请在 CDS Dashboard 中批准', expiresIn: 300 });
  });

  // GET /api/ai/request-status/:id — AI agent polls for approval status (public)
  app.get('/api/ai/request-status/:id', (req, res) => {
    const { id } = req.params;
    if (pendingAiRequests.has(id)) {
      res.json({ status: 'pending' });
      return;
    }
    // Check if approved
    const session = approvedAiSessions.get(id);
    if (session) {
      res.json({ status: 'approved', token: session.token, expiresAt: session.expiresAt });
      return;
    }
    res.json({ status: 'expired_or_rejected' });
  });

  // ── GitHub OAuth mode (P2) ──
  //
  // When CDS is started with CDS_AUTH_MODE=github, this block wires up
  // the OAuth routes and mounts a session-gate middleware. The middleware
  // redirects unauthenticated HTML requests to /login and rejects
  // unauthenticated API requests with 401. See:
  //   - cds/src/services/auth-service.ts
  //   - cds/src/middleware/github-auth.ts
  //   - doc/design.cds.multi-project.md section 七
  //   - doc/plan.cds.multi-project-phases.md P2
  //
  // P2 uses an in-memory AuthStore; P3 will swap it out for a MongoDB
  // implementation behind the same interface, no consumer changes required.
  if (authMode === 'github') {
    if (!authStore || !githubClient || !authService) {
      throw new Error('GitHub authentication services were not initialized');
    }

    app.use(
      '/api',
      createAuthRouter({
        authService,
        publicBaseUrl,
        ...browserCookieOptions,
      }),
    );

    // P5: workspace management API (requires github auth mode + valid session)
    const workspaceService = new WorkspaceService({
      store: authStore,
      github: githubClient,
    });
    app.use('/api/workspaces', createWorkspacesRouter({ workspaceService }));

    // resolveAgentKey 让 cdsp_/cdsg_/静态 AI key 在 github 模式下与人类会话同等
    // 放行（cookie 优先，无会话才认 key），并为 cdsp_ 戳 req.cdsProjectKey，使
    // /api/reports 等按项目作用域生效（PR #865 Codex P2，用户确认"都兼得"）。
    app.use(createGithubAuthMiddleware({
      authService,
      resolveAgentKey: (req) => resolveAiSession(req, deps.stateService),
      isPendingReplay: req => !!trustedClusterIdentity(req) || pendingReplayGate.isTrusted(req) || lifecycleGate.isTrusted(req),
      isPublicRequest: req => isPublicAccessRequestRoute(req.method, req.path),
      // 会话滑动续期后要重新下发 cookie，标志位必须与登录路由一致。
      ...browserCookieOptions,
    }));

    // Local username + password routes. Public endpoints (login / bootstrap)
    // are whitelisted in github-auth.ts PUBLIC_PATHS so they pass the gate;
    // authed endpoints (change-password / users / activity) read req.cdsUser
    // attached by the gate above — hence mounted AFTER the middleware.
    // 仅在持久化(mongo)后端开放首启 bootstrap：易失(memory)后端重启即清空，公开
    // bootstrap 会在每次重启后重新开放，github 模式下首个访客即可自封 system owner
    // （PR #865 Codex P1）。
    const bootstrapAllowed = !(authStore instanceof MemoryAuthStore);
    app.use('/api', createAuthLocalRouter({
      authService, stateService: deps.stateService, ...browserCookieOptions, bootstrapAllowed,
      availableProviders: { github: true, google: Boolean(accountProviders.google) },
    }));

    console.log(
      `  Auth: github mode (allowedOrgs: ${allowedOrgs.join(',') || '(any GitHub login allowed)'})`,
    );
  }

  if (authEnabled) {
    app.post('/api/login', async (req, res) => {
      const { username, password } = req.body || {};
      if (username === cdsUser && password === cdsPass) {
        const humanSessionToken = issueHumanSessionToken(cdsUser!, browserPassword());
        const proof = await rememberSystemBrowser(req, true);
        res.setHeader('Set-Cookie', [
          basicSessionCookie(humanSessionToken, sessionTtlMs, cookieSecure, hostSessionCookies),
          buildLogoutCookie(cookieSecure, hostSessionCookies),
          buildSsoLogoutCookie(cookieSecure, hostSessionCookies),
          ...(proof ?? []),
        ]);
        res.json({ success: true });
      } else {
        res.status(401).json({ error: '用户名或密码错误' });
      }
    });

    app.post('/api/logout', (req, res) => {
      const proof = systemBrowserProof(req);
      if (proof) void authService?.logout(proof).catch(() => {});
      res.setHeader('Set-Cookie', [
        buildLegacyLogoutCookie(cookieSecure, hostSessionCookies),
        buildLogoutCookie(cookieSecure, hostSessionCookies),
        buildSsoLogoutCookie(cookieSecure, hostSessionCookies),
        systemProofCookie('', 0),
      ]);
      res.json({ success: true });
    });
  }

  // Non-GitHub deployments still install a dynamic gate so an SSO-only
  // instance cannot advertise login while leaving dashboard/API routes open.
  // When both basic auth and SSO are disabled the middleware is a no-op.
  if (authMode !== 'github') {
    app.use(async (req, res, next) => {
      if (trustedClusterIdentity(req)) return next();
      if (pendingReplayGate.isTrusted(req) || lifecycleGate.isTrusted(req)) return next();
      const ssoGateEnabled = publicTicketSsoConfig(resolveSsoConfig()).enabled;
      if (authMode === 'disabled' && !ssoGateEnabled) return next();
      if (req.path === '/') return next();
      if ((req as typeof req & { cdsSsoIdentity?: unknown }).cdsSsoIdentity) return next();
      if (req.path === '/activate' || req.path === '/login' || req.path === '/connect-device' || req.path === '/login.html' || req.path === '/auth/sso' || req.path === '/api/login' || req.path === '/api/logout') return next();
      // 本地登录和首启状态必须先放行到 auth-local router；旧版服务未挂载
      // 时仍会落到 404，登录页据此回退 /api/login，保住原始单账号部署。
      if (req.path === '/api/auth/login' || req.path === '/api/auth/bootstrap' || req.path === '/api/auth/bootstrap-status') return next();
      if (req.path.startsWith('/api/ai/request-access') || req.path.startsWith('/api/ai/request-status/')) return next();
      // 被动授权:免密发起/轮询授权申请(github 模式同样放行,否则 agent 401)。
      if (isPublicAccessRequestRoute(req.method, req.path)) return next();
      if (req.path === '/api/cds-system/connections/authorize'
        || req.path === '/api/cds-system/connections/token'
        || req.path === '/api/cds-system/connections/accept'
        || (req.method === 'POST' && req.path === '/api/cds-system/integrations/bug-report/authorize')) return next();
      // GitHub webhook is public — it's authenticated by HMAC signature
      // verification inside the handler, not by the cookie/token middleware.
      if (req.method === 'POST' && req.path === '/api/github/webhook') return next();
      // E6 验收报告匿名分享：`/r/:token` 由 token 自鉴权（不可枚举随机串），公开只读。
      if (req.method === 'GET' && /^\/r\/[^/]+$/.test(req.path)) return next();
      // 公开状态页 `/s/:token` 与自由画板免登录只读分享 `/b/:token`：token 自鉴权，公开只读。
      if (req.method === 'GET' && /^\/s\/[a-f0-9]{32}$/.test(req.path)) return next();
      if (req.method === 'GET' && /^\/b\/[a-f0-9]{32}$/.test(req.path)) return next();
      // 验收报告图片资源：name 为内容寻址 sha256+扩展名（不可枚举），公开只读，
      // 供跨源（如 MAP 知识库）渲染报告时直接加载正文里的截图。
      if (req.method === 'GET' && req.path.startsWith('/api/reports/assets/')) return next();
      // WS3 MAP-KBTP peer-sync 协议端点：由配对码 / HMAC 自鉴权（路由内校验），放行登录网关。
      // 放行整个 /api/peer-sync/ 前缀（admin 除外）——含 MAP 发起方探测的 handshake/confirm、
      // finalize、cancel 等子路径，必须落到 peer-sync 路由（CDS 是单阶段 peer，confirm/finalize
      // 返回 404 让 MAP 识别为 legacy peer 继续配对），而不是被登录网关拦成 401——401 会使 MAP 的
      // legacy 判定（依赖 404，见 prd-api AdminPeerNodesController）失效而取消配对。协议端点各自
      // 在路由内做配对码 / HMAC 鉴权；`/api/peer-sync/admin/*` 不放行，管理端点仍需 CDS 登录。
      if (req.path.startsWith('/api/peer-sync/') && !req.path.startsWith('/api/peer-sync/admin/')) return next();
      if (/\.(css|js|ico|png|svg|woff2?)$/i.test(req.path)) return next();
      // Allow internal requests from widget proxy (/_cds/ → master)
      if (req.headers['x-cds-internal'] === '1') {
        const remoteIp = req.socket.remoteAddress || '';
        const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
        const url = req.url || '';
        const reqMethodUpper = (req.method || 'GET').toUpperCase();

        // ── SECURITY U/V (2026-05-10): resolve source project from preview host ──
        //
        // The /_cds proxy injects `x-cds-source-host` carrying the original
        // preview host (e.g. `main-prd-agent.example.com`). We strip the
        // configured root domain and find the project whose `slug` is the
        // longest suffix of the remaining label. The result is stashed on
        // `req._cdsSourceProject` for downstream:
        //   - bug U: per-deploy scope check (project A widget can't deploy B)
        //   - bug V: response-body filter on /api/branches and /api/projects
        //     (project A widget only sees its own services, not B/C's)
        //
        // If we cannot resolve a source project (host header missing, bad
        // suffix), the bypass falls back to "deny new endpoints, keep
        // pre-fix behavior on existing ones" — never silently widen scope.
        const sourceHost = String(req.headers['x-cds-source-host'] || '').toLowerCase();
        const explicitSourceProjectId = String(req.headers['x-cds-source-project-id'] || '').trim();
        const explicitSourceBranchId = String(req.headers['x-cds-source-branch-id'] || '').trim();
        let sourceProjectId: string | null = null;
        let sourceProjectSlug: string | null = null;
        // A service host need not end in the project slug. During master
        // fallback the forwarder can supply the host without a branch ID.
        // Use the published host index before any legacy suffix resolution.
        const readKind = widgetReadKind(reqMethodUpper, url);
        const previewHost = sourceHost.replace(/:\d+$/, '');
        if (isLoopback && readKind) {
          const routes = previewHost ? deps.getPublishedRoutes?.(previewHost) : undefined;
          // No slug fallback when the publisher is active, including startup
          // and route removal. Standalone workers attest their matched entry.
          const published = routes?.length || process.env.CDS_USE_FORWARDER === '1' ? routes ?? [] : undefined;
          const scope = widgetReadScope(previewHost, readKind, req.query,
            explicitSourceBranchId, explicitSourceProjectId, published, deps.stateService);
          if (!scope) {
            res.status(403).json({ error: 'source_project_mismatch' });
            return;
          }
          sourceProjectId = scope.projectId;
          sourceProjectSlug = scope.projectSlug;
        }
        if (!sourceProjectId && explicitSourceProjectId) {
          const project = deps.stateService.getProject(explicitSourceProjectId);
          if (project) {
            sourceProjectId = project.id;
            sourceProjectSlug = project.slug || project.id;
          }
        }
        if (!sourceProjectId && explicitSourceBranchId) {
          const branch = deps.stateService.getBranch(explicitSourceBranchId);
          const branchProjectId = branch?.projectId || (branch ? 'default' : null);
          const project = branchProjectId ? deps.stateService.getProject(branchProjectId) : null;
          if (project) {
            sourceProjectId = project.id;
            sourceProjectSlug = project.slug || project.id;
          }
        }
        if (!sourceProjectId && sourceHost) {
          const hostNoPort = sourceHost.split(':')[0];
          // Strip any of the configured root domains. We don't have direct
          // access to proxy.config.rootDomains here, but the host always ends
          // in a known suffix that the proxy already validated upstream — we
          // just need the label portion before the configured root domain.
          // Strategy: try every project's slug; pick the one that is either
          // exactly `hostNoPort` after stripping `.<something>`, or appears
          // as `-<slug>.<root>` suffix. We match by trying the longest slug
          // first against the full hostNoPort string.
          const projects = deps.stateService.getProjects();
          // Sort by slug length descending so multi-word slugs win over
          // their prefixes (e.g. `prd-agent` over `prd`).
          const sortedSlugs = [...projects]
            .filter((p) => p.slug)
            .sort((a, b) => b.slug.length - a.slug.length);
          if (!sourceProjectId) {
            for (const p of sortedSlugs) {
              // Match `-<slug>.` (preview v3) or `<slug>.` (single-segment host)
              // anywhere in the hostNoPort. We want the slug to be a complete
              // dash-bounded token immediately before the first `.` (root).
              const dotIdx = hostNoPort.indexOf('.');
              const before = dotIdx >= 0 ? hostNoPort.slice(0, dotIdx) : hostNoPort;
              if (before === p.slug || before.endsWith('-' + p.slug)) {
                sourceProjectId = p.id;
                sourceProjectSlug = p.slug;
                break;
              }
            }
          }
        }
        (req as any)._cdsSourceProject = { projectId: sourceProjectId, projectSlug: sourceProjectSlug };

        // Hard deny — even loopback GET is rejected on these endpoints
        const DENY: RegExp[] = [
          /\/effective-env\/reveal/,
          /\/container-exec/,
          /\/factory-reset/,
          /\/self-update/,
          /\/self-restart/,
          /\/storage-mode\/switch/,
          /\/cleanup(\?|$)/,
          /\/cleanup-orphans/,
          /\/cleanup-cross-project-services/,
          /\/prune-stale-branches/,
          /\/api\/env/,            // global/project env read+write (incl. reveal)
          /\/api\/projects\/[^/]+\/agent-keys/,
          /\/api\/projects\/[^/]+\/registry-credentials/i,
          /\/api\/global-agent-keys/,
          /\/api\/cluster\/(issue-token|join|strategy)/,
          /\/api\/cds-system\/connections\/(issue|accept)/,
          /\/api\/import-and-init/,
          /\/api\/import-config/,
          /\/api\/snapshots\/[^/]+\/rollback/,
        ];
        // GET allowlist — what the widget actually needs
        const ALLOW_GET: RegExp[] = [
          /^\/api\/branches(\?|$)/,
          /^\/api\/branches\/[^/]+(\?|$)/,
          /^\/api\/branches\/[^/]+\/(metrics|profile-overrides|effective-env)(\?|$)/,
          /^\/api\/branches\/stream/,
          /^\/api\/build-profiles(\?|$)/,
          /^\/api\/projects(\?|$)/,
          /^\/api\/projects\/[^/]+(\?|$)/,
          /^\/api\/activity-stream/,
          /^\/api\/config(\?|$)/,
          /^\/api\/me(\?|$)/,
          /^\/api\/auth\/status/,
          /^\/api\/cli-version/,
          /^\/api\/check-updates/,
          /^\/api\/bridge\/(check|navigate-requests|handshake-requests)/,
        ];
        // POST allowlist — widget log panel / bridge
        //
        // SECURITY U (2026-05-10): /api/branches/:id/deploy and
        // /api/branches/:id/deploy/:profile are back in this list so a
        // widget can "one-click redeploy" its OWN branch — but every match
        // is then gated by a per-request check that branch.projectId ===
        // source project resolved from the preview host. Cross-project
        // deploys (project A's widget asking for project B's branch) get
        // 403 forbidden_cross_project_deploy. cdscli flows are unaffected
        // because they don't carry x-cds-internal at all (they hit cookie
        // / X-AI-Access-Key auth instead).
        //
        // Historical context: PR #577 (P0.5) pulled these out entirely
        // because the bypass had no way to enforce ownership. Now that
        // resolveSourceProject + per-branch projectId check are in place,
        // we re-allow with a real scope guard.
        const ALLOW_POST: RegExp[] = [
          /^\/api\/branches\/[^/]+\/container-logs(\?|$)/,
          /^\/api\/branches\/[^/]+\/deploy(\?|$)/,
          /^\/api\/branches\/[^/]+\/deploy\/[^/]+/,
          /^\/api\/branches\/[^/]+\/stop(\?|$)/,
          /^\/api\/bridge\/(heartbeat|result|end-session|dismiss|approve|reject)/,
        ];
        const ALLOW_PUT: RegExp[] = [
          /^\/api\/build-profiles\/[^/]+\/deploy-mode/,
        ];
        const ALLOW_DELETE: RegExp[] = [
          /^\/api\/branches\/[^/]+(\?|$)/,
        ];

        const denied = DENY.some((re) => re.test(url));
        const allowedByMethod =
          (reqMethodUpper === 'GET' && ALLOW_GET.some((re) => re.test(url))) ||
          (reqMethodUpper === 'POST' && ALLOW_POST.some((re) => re.test(url))) ||
          (reqMethodUpper === 'PUT' && ALLOW_PUT.some((re) => re.test(url))) ||
          (reqMethodUpper === 'DELETE' && ALLOW_DELETE.some((re) => re.test(url)));

        if (!isLoopback || denied || !allowedByMethod) {
          res.statusCode = 403;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            error: 'forbidden_internal_bypass',
            reason: !isLoopback ? 'non-loopback' : (denied ? 'deny-listed' : 'not-allowlisted'),
            url: url.replace(/\?.*/, ''),
            method: reqMethodUpper,
          }));
          console.warn('[security] x-cds-internal bypass denied', {
            remoteIp, method: reqMethodUpper, url: requestPathForLogs(req, res).split('?')[0],
          });
          return;
        }

        // ── SECURITY AG/AH/AI: unified scope guard ──
        //
        // Catch-all replacement for the previous case-by-case deploy check.
        // Any path that carries a `<branchId>` or `<profileId>` is auto-
        // matched and verified to belong to the source project. This way a
        // newly added branch/profile-scoped widget endpoint is automatically
        // safe — we never need to remember to add a manual scope check.
        //
        // Patterns (by URL shape — we don't care about HTTP method):
        //   /api/branches/<branchId>/...                  → branch
        //   /api/branches/<branchId>                      → branch
        //   /api/bridge/<action>/<branchId>               → branch (check, navigate-requests, handshake-requests, state, command)
        //   /api/build-profiles/<profileId>/...           → profile
        //   /api/build-profiles/<profileId>               → profile
        //
        // Body-only branchId (POST /api/bridge/result) is also checked by
        // peeking at req.body.branchId once express.json has populated it.
        //
        // Endpoints exempt from this guard (no <id> in path, no projectId on
        // the resource, or list endpoints already filtered above):
        //   /api/branches            (list, filtered by branchesListRe)
        //   /api/build-profiles      (list, filtered by buildProfilesListRe)
        //   /api/bridge/heartbeat    (widget→server, server has no concept of project)
        //   /api/bridge/start-session, /api/bridge/end-session (branchId in body — TODO body guard)
        //   /api/bridge/handshake-requests/<reqId>/{approve,reject}
        //   /api/bridge/navigate-requests/<reqId>/dismiss
        //     (the trailing <reqId> here is NOT a branchId — it's an opaque request id;
        //      a reqId→branch lookup follow-up is tracked but not implemented yet)
        const SCOPED_BRANCH_RE: RegExp[] = [
          /^\/api\/branches\/([^/?#]+)(?:[/?]|$)/,
          // /api/bridge/<action>/<branchId> — only the actions whose 2nd segment IS a branchId.
          // approve/reject/dismiss take a reqId there, not a branchId — so we exclude them.
          /^\/api\/bridge\/(?:check|navigate-requests|handshake-requests|state|command)\/([^/?#]+)(?:[/?]|$)/,
        ];
        const SCOPED_PROFILE_RE: RegExp[] = [
          /^\/api\/build-profiles\/([^/?#]+)(?:[/?]|$)/,
        ];

        type GuardResult = { ok: true } | { ok: false; status: number; reason: string; extra?: Record<string, unknown> };

        const guardScopedRequest = (): GuardResult => {
          const pathOnly = url.replace(/\?.*/, '');

          for (const re of SCOPED_BRANCH_RE) {
            const m = re.exec(pathOnly);
            if (m) {
              const branchId = m[1];
              const branch = deps.stateService.getBranch(branchId);
              if (!branch) {
                // Let the route handler return 404 (don't pre-leak).
                return { ok: true };
              }
              const branchProjectId = branch.projectId || 'default';
              if (!sourceProjectId || branchProjectId !== sourceProjectId) {
                return {
                  ok: false,
                  status: 403,
                  reason: !sourceProjectId ? 'source-project-unresolved' : 'forbidden_cross_project_branch',
                  extra: { sourceProjectId, branchProjectId, branchId },
                };
              }
              return { ok: true };
            }
          }

          for (const re of SCOPED_PROFILE_RE) {
            const m = re.exec(pathOnly);
            if (m) {
              const profileId = m[1];
              const profile = deps.stateService.getBuildProfile(profileId);
              if (!profile) {
                return { ok: true };
              }
              const profileProjectId = profile.projectId || 'default';
              if (!sourceProjectId || profileProjectId !== sourceProjectId) {
                return {
                  ok: false,
                  status: 403,
                  reason: !sourceProjectId ? 'source-project-unresolved' : 'forbidden_cross_project_profile',
                  extra: { sourceProjectId, profileProjectId, profileId },
                };
              }
              return { ok: true };
            }
          }

          // POST /api/bridge/result — branchId is in the JSON body, not the path.
          // express.json middleware has already parsed req.body before this
          // middleware runs (json parser is registered earlier in the chain).
          if (reqMethodUpper === 'POST' && /^\/api\/bridge\/result(?:\?|$)/.test(pathOnly)) {
            const bodyBranchId = (req.body && typeof req.body === 'object')
              ? (req.body as Record<string, unknown>).branchId
              : undefined;
            if (typeof bodyBranchId === 'string' && bodyBranchId.length > 0) {
              const branch = deps.stateService.getBranch(bodyBranchId);
              if (branch) {
                const branchProjectId = branch.projectId || 'default';
                if (!sourceProjectId || branchProjectId !== sourceProjectId) {
                  return {
                    ok: false,
                    status: 403,
                    reason: !sourceProjectId ? 'source-project-unresolved' : 'forbidden_cross_project_branch',
                    extra: { sourceProjectId, branchProjectId, branchId: bodyBranchId, via: 'body' },
                  };
                }
              }
            }
          }

          return { ok: true };
        };

        const guardResult = guardScopedRequest();
        if (!guardResult.ok) {
          res.statusCode = guardResult.status;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            error: guardResult.reason,
            ...(guardResult.extra || {}),
          }));
          console.warn('[security] unified scope guard blocked', {
            remoteIp, method: reqMethodUpper, url,
            ...(guardResult.extra || {}),
          });
          return;
        }

        // ── SECURITY V: response-body filter for branches/projects GET ──
        //
        // The widget should only see entries for its own project. We wrap
        // res.json so that handlers downstream can produce the full list
        // unmodified, then we redact what doesn't belong to the source
        // project before flushing to the wire. Detail GETs for foreign
        // entries are converted to 403 instead of leaking shape/metadata.
        if (reqMethodUpper === 'GET' && sourceProjectId) {
          const pathOnly = url.replace(/\?.*/, '');
          const branchesListRe = /^\/api\/branches$/;
          const branchDetailRe = /^\/api\/branches\/([^/]+)$/;
          const projectsListRe = /^\/api\/projects$/;
          const projectDetailRe = /^\/api\/projects\/([^/]+)$/;
          const buildProfilesListRe = /^\/api\/build-profiles$/;

          const wrap = (filterFn: (body: any) => any) => {
            const origJson = res.json.bind(res);
            (res as any).json = (body: any) => {
              try {
                return origJson(filterFn(body));
              } catch {
                return origJson(body);
              }
            };
          };

          // Accept both project id and slug as valid identifiers for the
          // current source project — a widget loaded from
          // main-mdimp.example.com resolves sourceProjectId=<hash> + slug=mdimp,
          // but the widget script may request /api/projects/<slug>.
          // Without slug acceptance the bypass filter would 403 the widget's
          // own project (Bug AD: GET /api/projects/<slug> rejected).
          const matchesSourceProject = (id: string | null | undefined): boolean => {
            if (!id) return false;
            return id === sourceProjectId || id === sourceProjectSlug;
          };

          if (branchesListRe.test(pathOnly)) {
            wrap((body) => {
              if (!body || typeof body !== 'object') return body;
              const arr = Array.isArray(body.branches) ? body.branches : null;
              if (!arr) return body;
              const filtered = arr.filter((b: any) => {
                const pid = b?.projectId || 'default';
                return pid === sourceProjectId;
              });
              return { ...body, branches: filtered };
            });
          } else if (branchDetailRe.test(pathOnly)) {
            const m = branchDetailRe.exec(pathOnly)!;
            const branch = deps.stateService.getBranch(m[1]);
            const bpid = branch?.projectId || (branch ? 'default' : null);
            if (branch && bpid !== sourceProjectId) {
              res.statusCode = 403;
              res.setHeader('content-type', 'application/json');
              res.end(JSON.stringify({
                error: 'forbidden_cross_project_branch',
                sourceProjectId,
                branchProjectId: bpid,
              }));
              return;
            }
          } else if (projectsListRe.test(pathOnly)) {
            wrap((body) => {
              if (!body || typeof body !== 'object') return body;
              const arr = Array.isArray(body.projects) ? body.projects : null;
              if (!arr) return body;
              const filtered = arr.filter((p: any) => p?.id === sourceProjectId);
              return { ...body, projects: filtered, total: filtered.length };
            });
          } else if (projectDetailRe.test(pathOnly)) {
            const m = projectDetailRe.exec(pathOnly)!;
            if (!matchesSourceProject(m[1])) {
              res.statusCode = 403;
              res.setHeader('content-type', 'application/json');
              res.end(JSON.stringify({
                error: 'forbidden_cross_project_view',
                sourceProjectId,
                requestedProjectId: m[1],
              }));
              return;
            }
          } else if (buildProfilesListRe.test(pathOnly)) {
            // Bug AB (2026-05-10): the widget浮窗 lists "其他项目 service"
            // because `/api/build-profiles` returns the global table for
            // every project. Filter the response body so a widget loaded
            // under preview host main-prd-agent only sees profiles whose
            // projectId matches its own project. Legacy profiles without
            // an explicit projectId are treated as 'default' and only
            // surface for the legacy default project.
            wrap((body) => {
              if (!body || typeof body !== 'object') return body;
              const arr = Array.isArray(body.profiles) ? body.profiles : null;
              if (!arr) return body;
              const filtered = arr.filter((p: any) => {
                const pid = p?.projectId || 'default';
                return pid === sourceProjectId;
              });
              return { ...body, profiles: filtered };
            });
          }
        }

        return next();
      }

      // ── Cluster peer-to-peer endpoints ──
      //
      // These routes authenticate with X-Bootstrap-Token or X-Executor-Token
      // inside the route handler (see scheduler/routes.ts). The cookie-based
      // auth middleware doesn't know about those tokens, and would otherwise
      // reject all cross-node calls with 401 — which is exactly the bug that
      // broke `./exec_cds.sh connect` and the Dashboard's "加入集群" button.
      //
      // We bypass cookie auth for these specific method+path combinations
      // ONLY WHEN a cluster token header is present. This way a Dashboard
      // user (cookie-authenticated, no cluster token) still goes through
      // normal cookie auth — which is required so the Dashboard's
      // "踢出" button can call DELETE /api/executors/:id without hitting
      // the verifyPermanentToken wall downstream.
      //
      // The bypass is tightly scoped — GET /api/executors (list) and
      // /api/cluster/* (dashboard UI) still go through cookie auth.
      //
      // NOTE: local variable is `reqPath` (not `path`) because `path` is
      // already imported as the Node module at the top of this file.
      const reqMethod = req.method;
      const reqPath = req.path;
      const hasClusterToken =
        req.headers['x-bootstrap-token'] !== undefined ||
        req.headers['x-executor-token'] !== undefined;
      if (hasClusterToken) {
        if (reqMethod === 'POST' && reqPath === '/api/executors/register') return next();
        if (reqMethod === 'POST' && /^\/api\/executors\/[^/]+\/heartbeat$/.test(reqPath)) return next();
        if (reqMethod === 'DELETE' && /^\/api\/executors\/[^/]+$/.test(reqPath)) return next();
        if (reqMethod === 'POST' && /^\/api\/executors\/[^/]+\/drain$/.test(reqPath)) return next();
      }

      // MAP/CDS pairing long-token endpoint. The route itself validates that
      // the Bearer ct_ token belongs to the requested shared-service project.
      if (
        reqMethod === 'GET' &&
        /^\/api\/projects\/[^/]+\/instances$/.test(reqPath) &&
        /^Bearer\s+ct_/i.test(String(req.headers['authorization'] || ''))
      ) {
        return next();
      }
      if (
        reqMethod === 'POST' &&
        reqPath === '/api/cds-system/integrations/bug-report/authorize' &&
        /^Bearer\s+ct_/i.test(String(req.headers['authorization'] || ''))
      ) {
        return next();
      }
      if (
        (
          (reqMethod === 'GET' && /^\/api\/projects\/[^/]+\/runtime-capacity$/.test(reqPath)) ||
          (reqMethod === 'POST' && /^\/api\/projects\/[^/]+\/runtime-capacity\/reconcile$/.test(reqPath))
        ) &&
        /^Bearer\s+ct_/i.test(String(req.headers['authorization'] || ''))
      ) {
        return next();
      }
      if (
        /^\/api\/projects\/[^/]+\/agent-sessions(?:\/.*)?$/.test(reqPath) &&
        /^Bearer\s+ct_/i.test(String(req.headers['authorization'] || ''))
      ) {
        return next();
      }

      // 被动授权 — 发起/轮询授权申请的两个端点是 public(免密)。
      //
      // 这是「最短路径」的代价:agent 没有任何预置凭据也要能发起申请,否则又
      // 退回到「先给 agent 发钥匙」的前置步骤。免密的爆炸半径被严格限制:
      //   - 发起只能创建一条 pending 申请(路由内按项目限量防刷),不读不写不签发;
      //   - 轮询要 pollToken(发起时一次性返回给发起方),拿不到票据就取不走密钥;
      //   - 真正的密钥签发 100% 由用户在右下角亲手点批准。
      // 故这两个路径无条件放行;真正危险的 approve/reject/list 仍走下方鉴权。
      if (isPublicAccessRequestRoute(reqMethod, reqPath)) return next();

      // Persisted local-account session. In basic mode this is checked before
      // the legacy environment credential so both account systems can coexist
      // without weakening machine-key separation.
      const persistedToken = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
      let persistedSession = null;
      try {
        persistedSession = authService
          ? await authService.validateSession(persistedToken ?? null)
          : null;
      } catch (error) {
        next(error);
        return;
      }
      if (persistedSession) {
        if (persistedSession.renewed && persistedToken) {
          res.setHeader(
            'Set-Cookie',
            buildAccountSessionCookies(persistedSession.session, cookieSecure, hostSessionCookies),
          );
        }
        (req as any).cdsUser = persistedSession.user;
        (req as any).cdsSession = persistedSession.session;
        return next();
      }

      // Check original environment-account auth.
      const cookieToken = readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies));
      const headerToken = req.headers['x-cds-token'] as string | undefined;
      const humanCookieValid = authEnabled
        && verifyHumanSessionToken(cookieToken, cdsUser!, browserPassword(), sessionTtlMs);
      const machineHeaderValid = tokenMatches(headerToken, validToken);
      if (humanCookieValid || machineHeaderValid) {
        // 滑动续期：basic 模式的 cds_token 是静态派生值、服务端没有会话记录，
        // 只能靠「每次带 cookie 的已鉴权请求重发一次 cookie」来续。不这么做的话，
        // basic 部署会停在签发时那个固定期限上，完全吃不到统一的 7 天滑动策略。
        // header token（x-cds-token）走机器凭据，不涉及 cookie，不参与续期。
        if (humanCookieValid) {
          const renewedToken = issueHumanSessionToken(cdsUser!, browserPassword());
          const revision = basicSessionGeneration;
          const proof = systemBrowserProof(req) || req.path === '/api/auth/status' ? await rememberSystemBrowser(req) : undefined;
          if (basicSessionGeneration !== revision) {
            res.status(401).json({ error: 'session_ended', message: '系统账号会话已结束，请重新登录' });
            return;
          }
          res.setHeader('Set-Cookie', [
            basicSessionCookie(renewedToken, sessionTtlMs, cookieSecure, hostSessionCookies),
            ...(proof ?? []),
          ]);
          (req as any)._cdsCookieAuth = true;
          (req as any)._cdsBasicHumanAuth = true;
          (req as any).cdsUser = legacyAuthUser(cdsUser!, 'basic');
          if (monitorAccess && req.path === '/api/auth/status') await grantMonitorRead(req, res, monitorAccess);
        } else {
          (req as express.Request & { cdsLegacyMachineAuth?: true }).cdsLegacyMachineAuth = true;
        }
        // SECURITY P1 (2026-05-09): stamp a marker so secret-reveal handlers
        // can distinguish human cookie auth (admin-equivalent on this single-
        // tenant CDS) from machine credentials. Static AI_ACCESS_KEY and
        // global cdsg_ keys deliberately do NOT set this — see reveal /
        // customEnv masking in routes/branches.ts and routes/projects.ts.
        return next();
      }

      // Check AI session auth
      const aiSession = resolveAiSession(req, deps.stateService);
      if (aiSession) {
        (req as any)._aiSession = aiSession;
        return next();
      }

      if (req.path.startsWith('/api/')) {
        // CDS-CLI-005：让用户/Agent 一眼看清正确的 header 名。历史上反复出现
        // 的错误是用 `ai-access-key`（无 X- 前缀）→ Express 大小写不敏感命中
        // 不到 `x-ai-access-key` → 401 但提示"未登录"，AI 不知道哪里错。
        // 现在 alias 已兼容（见 resolveAiSession），但仍给出明确 hint，避免
        // 旧版客户端在 token 真不对时盲猜。
        const hasAnyKeyHeader =
          !!req.headers['x-ai-access-key'] ||
          !!req.headers['ai-access-key'] ||
          !!req.headers['x-cds-ai-token'] ||
          !!req.headers['authorization'];
        res.status(401).json({
          error: 'unauthorized',
          message: hasAnyKeyHeader
            ? '提供的访问凭据无效或已过期，CDS 拒绝该请求。'
            : '未登录或缺少访问凭据。',
          hint:
            '请在请求头中提供 X-AI-Access-Key（首选） 或 Authorization: Bearer <key>。' +
            '注意 header 名必须含 X- 前缀（兼容别名 ai-access-key / Authorization Bearer，' +
            '但不接受 access-key / cds-key 等其他变体）。',
          acceptedHeaders: [
            'X-AI-Access-Key',
            'Authorization: Bearer <key>',
            'ai-access-key (alias, 不推荐)',
          ],
        });
      } else {
        const target = req.originalUrl || req.url || '/project-list';
        res.redirect(302, `/login?redirect=${encodeURIComponent(target)}`);
      }
    });

    if (authEnabled) {
      console.log(`  Auth: enabled (user: ${cdsUser})`);
    } else if (publicTicketSsoConfig(resolveSsoConfig()).enabled) {
      console.log('  Auth: SSO-only mode');
    }
  }

  if (basicEnvFilePath) {
    const approvalCookie = '__Host-cds-system-password-approval';
    const approval = dashboardPasskeys && passkeyOrigin && hostSessionCookies && authService && authStore?.passkeys
      ? createSystemPasswordApproval(passkeyOrigin, authService, authStore.passkeys, process.env.CDS_SYSTEM_PASSWORD_APPROVER_IDS)
      : null;
    const isBasicHuman = (req: express.Request) =>
      (req as express.Request & { _cdsBasicHumanAuth?: boolean })._cdsBasicHumanAuth === true;
    const canApprove = (req: express.Request, res: express.Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      if (!isBasicHuman(req) || req.get('x-cds-token') || req.get('x-ai-access-key') || req.get('ai-access-key') || req.get('authorization')) {
        res.status(403).json({ code: 'system_password_human_required', error: '请使用系统管理员账号在 CDS 设置中发起改密。' });
        return false;
      }
      if (!approval || !passkeyOrigin || !acceptingPasskeys()) {
        res.status(409).json({ code: 'system_password_approval_unavailable', error: '此站点尚未配置改密审批通行密钥，请联系系统运维。' });
        return false;
      }
      if (req.get('host')?.toLowerCase() !== passkeyOrigin.host || req.get('origin') !== passkeyOrigin.origin) {
        res.status(403).json({ code: 'system_password_origin_invalid', error: '请在本站的 HTTPS 设置页面批准改密。' });
        return false;
      }
      return true;
    };
    const validatePassword = (req: express.Request, res: express.Response): string | undefined => {
      const { oldPassword, newPassword } = req.body || {};
      if (typeof oldPassword !== 'string' || !tokenMatches(oldPassword, cdsPass ?? '')) {
        res.status(400).json({ code: 'invalid_credentials', error: '原密码不正确' });
        return;
      }
      if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
        res.status(400).json({ code: 'password_too_short', error: `新密码长度至少 ${MIN_PASSWORD_LENGTH} 位` });
        return;
      }
      if (/[\x00\r\n]/.test(newPassword) || tokenMatches(newPassword, oldPassword)) {
        res.status(400).json({ code: 'invalid_new_password', error: '请设置不同且不含换行的密码' });
        return;
      }
      return newPassword;
    };

    app.post('/api/auth/change-password/approval', (req, res, next) => {
      if (!canApprove(req, res) || !approval) return;
      const newPassword = validatePassword(req, res);
      if (!newPassword) return;
      void approval.issue(newPassword).then(issued => {
        if (!issued) {
          res.status(429).json({ error: '待验证请求过多，请稍后重试。' });
          return;
        }
        res.append('Set-Cookie', authCookie(approvalCookie, issued.ticket, issued.expiresInSeconds));
        res.json(issued.options);
      }).catch(next);
    });

    app.post('/api/auth/change-password', (req, res, next) => {
      if (!isBasicHuman(req) || !cdsUser || !cdsPass) { next(); return; }
      if (!approval && authService) { next(); return; }
      if (!canApprove(req, res) || !approval) return;
      const newPassword = validatePassword(req, res);
      if (!newPassword) return;
      const oldPassword = cdsPass;
      const previousGeneration = basicSessionGeneration;
      const systemUsername = cdsUser;
      const ticket = readAuthCookie(req.get('cookie'), approvalCookie);
      res.append('Set-Cookie', authCookie(approvalCookie, '', 0));
      void approval.verify(ticket, newPassword, req.body?.approval).then(approver => {
        if (!approver) {
          res.status(403).json({ code: 'system_password_approval_required', error: '请用已指定的管理员通行密钥批准本次改密。' });
          return;
        }
        if (cdsPass !== oldPassword || basicSessionGeneration !== previousGeneration) {
          res.status(409).json({ code: 'system_password_stale', error: '系统密码已变更，请重新登录后再发起。' });
          return;
        }
        const generation = crypto.randomUUID();
        try {
          if (!rotateBasicPasswordInEnv(basicEnvFilePath, oldPassword, newPassword, { sessionGeneration: generation, audit: {
            id: crypto.randomUUID(),
            userId: approver.id,
            userLogin: approver.username || approver.githubLogin,
            action: 'system-password.rotate',
            targetType: 'user',
            targetId: legacyAuthUser(systemUsername, 'basic').id,
            summary: `批准并修改系统账号 ${systemUsername} 的登录密码`,
            at: new Date().toISOString(),
          } })) {
            res.status(409).json({ code: 'system_password_source_mismatch', error: '系统配置中的密码与当前登录配置不一致' });
            return;
          }
        } catch (error) {
          if (error instanceof EnvFileBusyError) {
            res.status(409).json({ code: 'system_password_source_busy', error: '系统配置正在更新，请稍后重试' });
            return;
          }
          res.status(503).json({ code: 'system_password_update_failed', error: '系统登录密码保存失败' });
          return;
        }
        cdsPass = newPassword;
        basicSessionGeneration = generation;
        if (monitorAccess) void clearReadPermits(monitorAccess);
        process.env.CDS_PASSWORD = newPassword;
        process.env.CDS_BASIC_SESSION_GENERATION = generation;
        validToken = makeToken(systemUsername, newPassword);
        res.setHeader('Set-Cookie', [buildLegacyLogoutCookie(cookieSecure, hostSessionCookies), authCookie(approvalCookie, '', 0)]);
        res.json({ ok: true });
      }).catch(next);
    });
  }

  if (basicEnvFilePath && authService && cdsUser && cdsPass) {
    app.use('/api', createSystemPasswordRouter({
      authService,
      target: { id: legacyAuthUser(cdsUser, 'basic').id, name: cdsUser },
      currentGeneration: () => basicSessionGeneration,
      sessions: () => authService.systemBrowserSessions(legacyAuthUser(cdsUser, 'basic').id, basicSessionGeneration || undefined),
      verifyPassword: password => tokenMatches(password, cdsPass!),
      rotate: (current, next, generation, expectedGeneration) => {
        if (basicSessionGeneration !== expectedGeneration || !tokenMatches(current, cdsPass!)) {
          throw new AccountActionError(409, 'account_impact_changed', '系统账号已变更，请重新确认');
        }
        try {
          if (!rotateBasicPasswordInEnv(basicEnvFilePath, current, next, { sessionGeneration: generation })) {
            throw new AccountActionError(409, 'system_password_source_mismatch', '系统配置中的口令与当前登录配置不一致');
          }
        } catch (error) {
          if (error instanceof EnvFileBusyError) {
            throw new AccountActionError(409, 'system_password_source_busy', '系统配置正在更新，请稍后重试');
          }
          throw error;
        }
        cdsPass = next;
        basicSessionGeneration = generation;
        if (monitorAccess) void clearReadPermits(monitorAccess);
        process.env.CDS_PASSWORD = next;
        process.env.CDS_BASIC_SESSION_GENERATION = generation;
        validToken = makeToken(cdsUser, next);
      },
    }));
    app.post('/api/auth/change-password', (req, res, next) => {
      if ((req as express.Request & { _cdsBasicHumanAuth?: boolean })._cdsBasicHumanAuth !== true) {
        next();
        return;
      }
      res.status(409).json({ code: 'account_action_required', error: '请在系统账号中逐次确认这次口令变更' });
    });
  }

  // Basic mode now exposes the same persisted local-user routes as GitHub
  // mode. Public bootstrap stays closed because the original environment
  // account already exists and acts as the system owner.
  if (authMode === 'basic' && authService) {
    app.use('/api', createAuthLocalRouter({
      authService,
      stateService: deps.stateService,
      ...browserCookieOptions,
      bootstrapAllowed: false,
      reservedUsernames: cdsUser ? [cdsUser] : [],
      systemPasswordActivity: basicEnvFilePath ? () => readSystemPasswordActivity(basicEnvFilePath) : undefined,
      availableProviders: { github: Boolean(accountProviders.github), google: Boolean(accountProviders.google) },
      legacyLogin: async ({ username, password }, req) => {
        if (username !== cdsUser || password !== cdsPass) return null;
        return {
          user: toPublicUser(legacyAuthUser(cdsUser!, 'basic')),
          setCookie: basicSessionCookie(
            issueHumanSessionToken(cdsUser!, browserPassword()),
            sessionTtlMs,
            cookieSecure,
            hostSessionCookies,
          ),
          proofCookies: await rememberSystemBrowser(req, true),
        };
      },
    }));
  }
  if (accountRecovery) app.use('/api', accountRecovery.managedRouter);
  if (authService) app.use('/api', createAccountProposalsRouter(authService, deps.stateService));
  if (authService) app.use('/api', createKeyNotificationOwnersRouter({
    state: deps.stateService, auth: authService,
    systemAccount,
  }));
  if (authMode === 'disabled' && !publicTicketSsoConfig(resolveSsoConfig()).enabled) {
    console.warn(
      '  Auth warning: disabled — set CDS_AUTH_MODE=github (+ CDS_GITHUB_CLIENT_ID/SECRET/ALLOWED_ORGS) or CDS_USERNAME/CDS_PASSWORD to enable login',
    );
  }

  // SSO configuration is persisted by StateService (JSON or Mongo backing
  // store) and mounted after the active auth gate, so anonymous callers may
  // inspect only the redacted public capability endpoint above.
  app.use(
    '/api',
    createTicketSsoConfigRouter({
      getConfig: resolveSsoConfig,
      saveConfig: (config) => deps.stateService.setSsoConfig(config),
      normalizeConfig: normalizeTicketSsoConfig,
      isEnvironmentManaged: () => isTicketSsoEnvironmentManaged(),
      canWriteConfig: (req) => {
        const request = req as typeof req & {
          _cdsCookieAuth?: boolean;
          cdsSession?: unknown;
        };
        if (request.cdsSession && isHumanSystemOwner(req)) {
          return true;
        }
        if (authMode === 'basic') {
          const cookieToken = readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies));
          const headerToken = typeof req.headers['x-cds-token'] === 'string'
            ? req.headers['x-cds-token']
            : '';
          return verifyHumanSessionToken(cookieToken, cdsUser!, browserPassword(), sessionTtlMs)
            || tokenMatches(headerToken, validToken);
        }
        return false;
      },
    }),
  );

  // esbuild将发布入口扁平到dist，目录回退应与实际SPA产物同址。
  app.use('/api', createInstanceCatalogRouter(deps.config.repoRoot,
    path.resolve(__dirname, '..', 'web', 'dist', 'cds-instances.json')));

  app.get('/api/cluster/identity/status', (req, res) => sendClusterIdentityStatus(req, res, clusterIdentity));
  app.put('/api/cluster/identity/config', async (req, res) => {
    res.locals.cdsSuppressRequestBodyLog = true;
    if (!isHumanSystemOwner(req) && resolveAiSession(req, deps.stateService)?.id !== 'static') {
      res.status(403).json({ error: 'cluster_owner_required', message: '只有系统管理员可以配置集群身份，请联系系统管理员。' }); return;
    }
    try {
      if (req.body?.role === 'member' && clusterIdentity.getConfig()?.role !== 'member' && app.locals.dtsService) {
        const dts = app.locals.dtsService as DtsService;
        if (dts.store.configured()) for (const p of deps.stateService.getProjects()) {
          if ((await dts.store.activeRuns<DtsRun>(p.id)).length) {
            res.status(409).json({ error: 'dts_writer_active', message: '本节点仍有未确认结束的数据同步任务，请先核对并停止，再加入统一集群。' }); return;
          }
        }
      }
      clusterIdentity.configure(req.body); res.json(clusterIdentity.status());
    }
    catch (error) {
      if ((error as { code?: string }).code === 'cluster_identity_pinned') {
        res.status(409).json({ error: 'cluster_identity_pinned', message: '该节点已加入现有集群，不能切换为独立身份；请保留原集群、节点和角色后重试。' }); return;
      }
      res.status(400).json({ error: 'cluster_config_invalid', message: '集群身份配置不完整，请核对节点与项目绑定后重试。' });
    }
  });
  app.get('/api/cluster/identity/login', (req, res) => clusterIdentity.login(req, res));

  if (!isPreviewInstance()) app.use(createPlanningPreviewAccessRouter(previewAccess,
    () => deps.stateService.getProjects().filter(project => !project.mirror).map(project => project.id), client => lookupPreviewDecision(client),
    authService && clusterIdentity.getConfig()?.role !== 'member' ? {
      projects: () => deps.stateService.getProjects().filter(project => !project.mirror && supportsHumanProjectGrant(project))
        .map(project => ({ id: project.id, name: project.aliasName || project.name })),
      members: async projectId => (await projectMemberDirectory(projectId))
        .map(user => ({ id: user.id, name: user.name || user.username || user.githubLogin })),
    } : undefined));
  app.use(createHumanProjectAccessMiddleware(deps.stateService, id => acceptanceTaskService.designTaskProject(id)));
  if (authService) app.use('/api', createUserProjectAccessRouter({ stateService: deps.stateService, authService,
    canApprovePreviewRequest: async (req, requestId, projectId, subject) => {
      if (isPreviewInstance() || clusterIdentity.getConfig()?.role === 'member') return false;
      const person = previewAccessPerson(req);
      return !!person && previewAccess.canApprove(projectId, requestId, subject, person);
    },
  }));

  if (authMode !== 'github') {
    app.get('/api/me', (req, res) => {
      const request = req as typeof req & {
        cdsSsoIdentity?: { username: string; displayName: string; email?: string | null };
        _cdsCookieAuth?: boolean;
        cdsUser?: CdsUser;
        cdsSession?: { createdAt?: string; expiresAt?: string };
      };
      const ssoIdentity = request.cdsSsoIdentity;
      if (authMode !== 'disabled' && !ssoIdentity && !request.cdsUser) {
        // The outer basic-auth gate validates both the cds_token cookie and
        // the supported X-CDS-Token header, then stamps this human marker.
        // Trust that single validation result so /api/me stays consistent
        // with every other protected endpoint.
        if (!request._cdsCookieAuth) {
          res.status(401).json({ error: 'unauthenticated' });
          return;
        }
      }
      const username = ssoIdentity?.username
        || request.cdsUser?.username
        || request.cdsUser?.githubLogin
        || (authMode === 'basic' ? cdsUser : 'anonymous');
      const user = request.cdsUser ?? legacyAuthUser(username || 'anonymous', authMode);
      res.json({
        username,
        user: ssoIdentity
          ? {
              ...user,
              username: ssoIdentity.username,
              name: ssoIdentity.displayName,
              email: ssoIdentity.email ?? null,
              authProvider: resolveSsoConfig().providerId,
            }
          : {
              ...toPublicUser(user),
              orgs: user.orgs,
            },
        session: request.cdsSession
          ? {
              createdAt: request.cdsSession.createdAt ?? null,
              expiresAt: request.cdsSession.expiresAt ?? null,
            }
          : null,
        authMode,
        authEnabled: authMode !== 'disabled' || Boolean(ssoIdentity),
      });
    });
  }

  const improvementAccess = createImprovementAccess({
    primary: () => authMode !== 'disabled' && clusterIdentity.getConfig()?.role !== 'member',
    publicBaseUrl: configuredPublicBaseUrl, hostSessionCookies,
  });
  app.get('/api/auth/status', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const sessionUser = (req as {
      cdsUser?: {
        id?: string;
        username?: string | null;
        githubLogin?: string | null;
        name?: string | null;
        avatarUrl?: string | null;
        isSystemOwner?: boolean;
        isAdministrator?: boolean;
        authProvider?: string;
      };
    }).cdsUser;
    const ssoIdentity = (req as typeof req & {
      cdsSsoIdentity?: { username: string; displayName: string };
    }).cdsSsoIdentity;
    const activeProvider = ssoIdentity
      ? 'sso'
      : sessionUser?.authProvider
        ?? (authMode === 'basic' ? 'legacy' : null);
    const user = ssoIdentity
      ? {
          username: ssoIdentity.username,
          name: ssoIdentity.displayName,
          authProvider: resolveSsoConfig().providerId,
          isSystemOwner: false,
        }
      : sessionUser
      ? {
          id: sessionUser.id ?? null,
          username: sessionUser.username ?? null,
          githubLogin: sessionUser.githubLogin ?? null,
          name: sessionUser.name ?? sessionUser.githubLogin ?? sessionUser.username ?? null,
          avatarUrl: sessionUser.avatarUrl ?? null,
          isSystemOwner: isHumanSystemOwner(req),
          role: sessionUser.isSystemOwner ? 'owner' : sessionUser.isAdministrator ? 'admin' : 'member',
          authProvider: sessionUser.authProvider ?? (authMode === 'github' ? 'github' : 'legacy'),
        }
      : authMode === 'basic'
        ? { username: cdsUser, authProvider: 'legacy', isSystemOwner: true }
        : null;
    res.json({
      improvementAccess: improvementAccess(req),
      healingAccess: Boolean((healing || healingPreview) && authMode !== 'disabled' && canInspectHealing(req)
        || healingPreview && publicWorkspacePreview()),
      healingObservations: Boolean(healing && authMode !== 'disabled' && isAuthenticatedHuman(req)),
      approvalCapabilities: {
        operator: isHumanSystemOwner(req),
        accessRequests: authMode === 'disabled' || isHumanSystemOwner(req),
      },
      previewAccessNotices: !isPreviewInstance() && Boolean(previewAccessPerson(req)),
      designReviewNotices: !isPreviewInstance() && Boolean(authService && previewAccessPerson(req)),
      accountApprovalNotices: !isPreviewInstance() && Boolean(authService?.accountActions && isHumanSystemOwner(req)),
      mode: ssoIdentity ? 'sso' : authMode,
      enabled: authMode !== 'disabled' || Boolean(ssoIdentity),
      activeProvider,
      logoutEndpoint: ssoIdentity
        ? '/api/auth/sso/logout'
        : sessionUser && sessionUser.authProvider !== 'legacy'
          ? '/api/auth/logout'
          : authMode === 'basic'
            ? '/api/logout'
            : authMode === 'github'
              ? '/api/auth/logout'
            : null,
      postLogoutRedirect: ssoIdentity ? '/login' : null,
      ...(passkeysEnabled(req) && sessionUser?.id && !ssoIdentity && sessionUser.authProvider !== 'legacy'
        && (dashboardPasskeys || isHumanSystemOwner(req))
        ? { canUsePasskeys: true } : {}),
      ...(hostedSiteLogin && acceptingHostSessions() && req.get('host')?.toLowerCase() === passkeyOrigin?.host
        && sessionUser && isHumanSystemOwner(req) && !ssoIdentity && sessionUser.authProvider !== 'legacy'
        ? { hostedSiteSso: true } : {}),
      user,
    });
  });

  // Always stamp req.cdsProjectKey for any request that carries a
  // project-scoped Agent Key, regardless of auth mode. The auth
  // middleware above already does this when enabled; this fallback
  // ensures the enforcement hook (assertProjectAccess in
  // routes/projects.ts) sees the scope even when cookie auth is
  // disabled. Explicit keys still have to be valid on protected APIs.
  app.use((req, _res, next) => {
    const h = trustedClusterIdentity(req) ? undefined : presentedAiAccessKey(req);
    // Even on an open controller receipts and approval grants belong to a verified caller.
    const taskTraffic = req.get('x-cds-task-request') !== undefined || req.get('x-cds-draft-request') !== undefined
      || /^\/api\/projects\/[^/]+\/(?:(?:draft|task)-access-requests|design\/(?:boards|feedback))(?:\/|$)/.test(req.path);
    if (authMode === 'disabled' && (isOperatorTraffic(req.path) || taskTraffic)
        && !isAuthenticatedHuman(req) && !trustedClusterIdentity(req)) {
      const session = resolveAiSession(req, deps.stateService);
      if (session) Object.assign(req, { _aiSession: session });
    }
    const rejectInvalidAgentKey = () => authMode === 'disabled' && req.path.startsWith('/api/')
      && !isPublicAccessRequestRoute(req.method, req.path) && !isAuthenticatedHuman(req)
      && resolveAiSession(req, deps.stateService)?.id !== 'static';
    if (h && h.startsWith('cdsp_') && !(req as unknown as { cdsProjectKey?: unknown }).cdsProjectKey) {
      const match = deps.stateService.findAgentKeyForAuth(h);
      if (match && projectKeyAllowsRequest(req, match, deps.stateService)) {
        deps.stateService.touchAgentKeyLastUsed(match.projectId, match.keyId);
        (req as unknown as { cdsProjectKey?: { projectId: string; keyId: string } })
          .cdsProjectKey = match;
      } else if (!match && rejectInvalidAgentKey()) {
        _res.status(401).json({ error: 'invalid_agent_key', message: '密钥无效或已到期，请核对后重试。' });
        return;
      }
    }
    // 用户级凭证（cdsu_）的同款兜底 —— stamp req.cdsPrincipal。
    //
    // 上面的鉴权中间件只在**启用鉴权**时跑；auth=disabled（本地 dev / 预览实例）
    // 下它整段被跳过，于是 cdsPrincipal 永远不被 stamp，身份层的路由拿不到主体、
    // 一律回 401 —— 路由在、鉴权分支也在，只有这一处没接上，页面照常渲染、
    // 测试照常绿（predicate-and-wiring-discipline 形状 2）。本地端到端跑一遍才
    // 撞出来，因此按 cdsp_ / cdsg_ 的同一形状补齐。
    if (h && h.startsWith('cdsu_') && !(req as unknown as { cdsPrincipal?: unknown }).cdsPrincipal) {
      if (userCredentialRouteAllowed(req.method, req.path)) {
        const principalCtx = resolveUserCredential(deps.stateService, h);
        if (principalCtx) {
          (req as unknown as { cdsPrincipal?: { principalId: string; credentialId: string } })
            .cdsPrincipal = principalCtx;
        }
      }
    }

    // Parallel fallback for cdsg_ global keys — stamp req.cdsAccess so scope
    // enforcement works even when cookie auth is disabled (mirrors the cdsp_
    // fallback above). Cheap no-op when header absent / key malformed.
    if (h && h.startsWith('cdsg_') && !(req as unknown as { cdsAccess?: unknown }).cdsAccess) {
      const gmatch = deps.stateService.findGlobalAgentKeyForAuth(h);
      if (gmatch) {
        deps.stateService.touchGlobalAgentKeyLastUsed(gmatch.keyId);
        (req as unknown as { cdsAccess?: { keyId: string; access: AgentKeyAccess } })
          .cdsAccess = { keyId: gmatch.keyId, access: gmatch.access };
        stampSingleProjectScope(req, gmatch);
      } else if (rejectInvalidAgentKey()) {
        _res.status(401).json({ error: 'invalid_agent_key', message: '密钥无效或已到期，请核对后重试。' });
        return;
      }
    }

    // ── create-only 全局 Key 的系统级默认拒绝门卫（Codex P1 深层修复，2026-07-09）──
    //
    // 签发全局 Key 的默认作用域是「只能创建新项目」(canCreateProjects:true,
    // projects:[])。这把 key 的**唯一**合法用途就是 POST /api/projects 建项目;建成
    // 后立刻改用返回的项目级 cdsp_ key 操作新项目。它对任何现有资源都无授权。
    //
    // 但 CDS 有 11+ 个 router、大量端点历史上把「无 cdsProjectKey」当成管理员放行,
    // 逐个补 assertProjectAccess/assertUnscopedAdmin 是打地鼠。这里在**所有 /api
    // router 之前**加一道系统级兜底:create-only key 只允许「建项目 + 只读」,其余
    // 一律 403。既堵死当前已知/未知的写路由绕过,又不影响带作用域的 cdsg_(projects
    // 列表/all,走各自 assertProjectAccess)与 cdsp_/cookie/bootstrap。
    const acc = (req as unknown as { cdsAccess?: { access: AgentKeyAccess } }).cdsAccess?.access;
    if (
      acc &&
      acc.canCreateProjects === true &&
      Array.isArray(acc.projects) &&
      acc.projects.length === 0 &&
      req.path.startsWith('/api/')
    ) {
      const method = req.method.toUpperCase();
      const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
      const isCreateProject = method === 'POST' && req.path === '/api/projects';
      if (!isRead && !isCreateProject) {
        _res.status(403).json({
          error: 'create_only_key_forbidden',
          message:
            '这把「只能创建新项目」的全局 Key 仅可调用创建项目（POST /api/projects）与只读接口。建项目后请改用返回的项目级 Key 操作该项目。',
        });
        return;
      }
    }
    next();
  });

  app.use('/api', restrictTaskRoute);

  // ── /api/self-status: 注册在 auth middleware 之后 + 所有 /api router 之前 ──
  //
  // 用户反复反馈:「点更新后看不出真的更新了没」「/api/self-status 一直 400」。
  // 根因是 11+ 个 router 都挂在 /api,任何一个里有 catch-all 或上层 middleware
  // 抢答都会让请求 4xx/5xx,根本到不了我的 handler。所以放在 router 链 *之前*。
  //
  // **但**(Codex PR #524 P2 反馈)不能再像最初那样放在 auth middleware 之前 ——
  // 那会让 currentBranch / headSha / selfUpdateHistory 在 GitHub 或 cookie 鉴权
  // 部署上变成无认证可读,泄露内部 commit 信息。当前位置:auth + agent key 之后,
  // /api router 之前 —— 鉴权生效 + 仍然抢在 router 链前。
  //
  // 这个版本是「轻量同步」版:只读 git HEAD + 自更新历史 + web build sha,**不**做
  // git fetch(慢、可能挂)。完整版(含 fetch + ahead 计算)仍在 branches.ts 里给
  // 「我要主动检查 GitHub 远端」的 case 用,前端可以两个都打。
  app.get('/api/self-status', async (req, res, next) => {
    // ?probe=remote 走完整版(branches.ts 里的 router handler):做 git fetch +
    // 算 ahead 数。Bugbot PR #524 反馈:之前顶层 handler 无条件抢答,即使带
    // ?probe=remote 也走轻量分支,GlobalUpdateBadge 永远拿到 remoteAheadCount=0,
    // "有更新"角标永远不会亮。next() 让请求继续流到 app.use('/api', router)。
    if (req.query.probe === 'remote') {
      return next();
    }
    const repoRoot = deps.config.repoRoot;
    const degradedReasons: string[] = [];
    type LocalStatusRead = 'git rev-parse --abbrev-ref HEAD' | 'git symbolic-ref --quiet --short refs/remotes/origin/HEAD'
      | 'git rev-parse --short HEAD' | 'git log -1 --format=%cI HEAD';
    const safeExec = async (cmd: LocalStatusRead, fallback = ''): Promise<string> => {
      try {
        const started = performance.now();
        const r = await deps.shell.exec(cmd, { cwd: repoRoot, timeout: 3000 }).catch(error => {
          // 仅当操作池明确拒绝派发时，允许固定的本机读命令使用普通观察槽。
          // 不占部署核对和清理预留，不重试已执行的命令，不用旧缓存代替当前版本。
          const remaining = Math.floor(3000 - (performance.now() - started));
          if (!(error instanceof OperationSlotsBusyError) || remaining < 1) throw error;
          return deps.shell.exec(cmd, { cwd: repoRoot, timeout: remaining, executionLane: 'observation' });
        });
        if (r.exitCode !== 0) {
          degradedReasons.push(`${cmd.slice(0, 40)} exit=${r.exitCode}`);
          return fallback;
        }
        return r.stdout.trim();
      } catch (err) {
        degradedReasons.push(`${cmd.slice(0, 40)}: ${(err as Error).message}`);
        return fallback;
      }
    };
    try {
      const rawCurrentBranch = await safeExec('git rev-parse --abbrev-ref HEAD');
      const currentBranch = resolveSelfUpdateTargetBranch(rawCurrentBranch);
      const detachedHead = rawCurrentBranch.trim() === 'HEAD';
      const recommendedBranch = recommendSelfUpdateTargetBranch(
        currentBranch,
        [],
        resolveRemoteDefaultBranch(
          await safeExec('git symbolic-ref --quiet --short refs/remotes/origin/HEAD'),
        ),
      );
      const headSha = await safeExec('git rev-parse --short HEAD');
      const headIso = await safeExec('git log -1 --format=%cI HEAD');

      let history: ReturnType<typeof deps.stateService.getSelfUpdateHistory> = [];
      try {
        history = deps.stateService.getSelfUpdateHistory(20);
      } catch (err) {
        degradedReasons.push(`getSelfUpdateHistory: ${(err as Error).message}`);
      }

      // web bundle SHA — exec_cds.sh 的 build_web 成功后写到 cds/web/dist/.build-sha
      // 文件不在 = build 失败 / dist 缺失 = 用户看到的 UI 是上次成功 build 的 bundle
      let webBuildSha = '';
      let webBuildError = ''; // build_web 失败时 exec_cds.sh 会写 .build-error 标记
      try {
        const shaFile = path.resolve(repoRoot, 'cds', 'web', 'dist', '.build-sha');
        if (fs.existsSync(shaFile)) {
          webBuildSha = fs.readFileSync(shaFile, 'utf8').trim();
        }
        const errFile = path.resolve(repoRoot, 'cds', 'web', 'dist', '.build-error');
        if (fs.existsSync(errFile)) {
          webBuildError = fs.readFileSync(errFile, 'utf8').trim().slice(0, 2000);
        }
      } catch (err) {
        degradedReasons.push(`webBuildSha: ${(err as Error).message}`);
      }
      const bundleFreshness = await computeBundleFreshness({
        repoRoot,
        shell: deps.shell,
        headSha,
        bundleSha: webBuildSha,
        buildError: webBuildError,
      });
      if (bundleFreshness.staleReason === 'diff-failed' || bundleFreshness.staleReason === 'invalid-sha') {
        degradedReasons.push(`bundleFreshness: ${bundleFreshness.detail || bundleFreshness.staleReason}`);
      }
      const pidStartedAt = (globalThis as unknown as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT || null;
      const lastUpdate = history[0] || null;
      // 判定只在 self-restart-wait.ts 一处：这里是 cdscli 与维护页真正打的那个 /api/self-status，
      // 以前自己比 pid 与更新时刻，排空等待期间会说 incomplete 而不是 pending，也没有 restartWait
      // （Codex #1543 P2）。
      const restartWaitState = getRestartWait();
      const restartWait = restartWaitState
        ? {
            phase: restartWaitState.phase,
            source: restartWaitState.source,
            waitedMs: restartWaitState.waitedMs,
            timeoutMs: restartWaitState.timeoutMs,
            pendingRuns: restartWaitState.pendingRuns,
            message: describeRestartWait(restartWaitState),
          }
        : null;
      const restartStatus = resolveRestartStatus({
        activeSelfUpdate: deps.stateService.getActiveSelfUpdate(),
        restartWait: restartWaitState,
        lastSelfUpdate: lastUpdate as { status?: string; updateMode?: string; ts?: string; noOp?: boolean } | null,
        daemonReadyAt: deps.stateService.getState().daemonReadyAt || null,
        pidStartedAt,
      });

      res.json({
        currentBranch,
        detachedHead,
        recommendedBranch,
        headSha,
        headIso,
        // 顶层版不调 git fetch — 远端检查留给 /api/self-status?probe=remote(详见 branches.ts)
        fetchOk: false,
        fetchError: 'top-level lightweight version — call /api/self-status?probe=remote for ahead-check',
        remoteAheadCount: 0,
        localAheadCount: 0,
        remoteAheadSubjects: [],
        runningPid: process.pid,
        pidStartedAt,
        restartStatus,
        restartWait,
        selfMaintenance: selfMaintenance.observe(),
        lastSelfUpdate: lastUpdate,
        selfUpdateHistory: history,
        webBuildSha,
        webBuildError,
        bundleStale: bundleFreshness.bundleStale,
        bundleFreshness,
        degraded: degradedReasons.length > 0 ? { reasons: degradedReasons } : null,
      });
    } catch (err) {
      // 兜底:即使前面所有 try/catch 都崩,也返 200 让前端不至于显示 "400 banner"。
      res.json({
        currentBranch: '',
        detachedHead: false,
        recommendedBranch: 'main',
        headSha: '',
        headIso: '',
        fetchOk: false,
        fetchError: '',
        remoteAheadCount: 0,
        localAheadCount: 0,
        remoteAheadSubjects: [],
        runningPid: process.pid,
        pidStartedAt: (globalThis as unknown as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT || null,
        restartStatus: 'not_required',
        selfMaintenance: selfMaintenance.observe(),
        lastSelfUpdate: null,
        selfUpdateHistory: [],
        webBuildSha: '',
        webBuildError: '',
        bundleStale: false,
        degraded: { reasons: [`top-level handler caught: ${(err as Error).message}`] },
      });
    }
  });

  // ── AI pairing management (requires auth) ──
  // GET /api/ai/pending — list pending pairing requests
  app.get('/api/ai/pending', (_req, res) => {
    res.json({ requests: Array.from(pendingAiRequests.values()) });
  });

  // POST /api/ai/approve/:id — approve a pairing request
  app.post('/api/ai/approve/:id', (req, res) => {
    const { id } = req.params;
    const request = pendingAiRequests.get(id);
    if (!request) { res.status(404).json({ error: '请求不存在或已过期' }); return; }

    pendingAiRequests.delete(id);
    const token = crypto.randomBytes(32).toString('hex');
    const session: ApprovedAiSession = {
      id,
      agentName: request.agentName,
      token,
      approvedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), // 24h
    };
    approvedAiSessions.set(id, session);

    broadcastAiPairing('request-approved', { id, agentName: request.agentName });
    broadcastActivity({
      id: ++activitySeq, ts: new Date().toISOString(),
      method: 'AI', path: `批准 ${request.agentName} 连接`,
      status: 200, duration: 0, source: 'user',
    });
    console.log(`  [AI Pairing] Approved: ${request.agentName} (${id}), expires in 24h`);

    res.json({ success: true, session: { id, agentName: session.agentName, expiresAt: session.expiresAt } });
  });

  // POST /api/ai/reject/:id — reject a pairing request
  app.post('/api/ai/reject/:id', (req, res) => {
    const { id } = req.params;
    if (!pendingAiRequests.has(id)) { res.status(404).json({ error: '请求不存在或已过期' }); return; }
    pendingAiRequests.delete(id);
    broadcastAiPairing('request-rejected', { id });
    res.json({ success: true });
  });

  // GET /api/ai/sessions — list active AI sessions
  app.get('/api/ai/sessions', (_req, res) => {
    const now = new Date();
    const active = Array.from(approvedAiSessions.values())
      .filter(s => new Date(s.expiresAt) > now)
      .map(s => ({ id: s.id, agentName: s.agentName, approvedAt: s.approvedAt, expiresAt: s.expiresAt }));
    res.json({ sessions: active });
  });

  // DELETE /api/ai/sessions/:id — revoke an AI session
  app.delete('/api/ai/sessions/:id', (req, res) => {
    approvedAiSessions.delete(req.params.id);
    res.json({ success: true });
  });

  // GET /api/ai/pairing-stream — SSE for dashboard to receive pairing notifications
  app.get('/api/ai/pairing-stream', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'close' });
    aiPairingClients.add(res);
    // Send existing pending requests
    for (const req of pendingAiRequests.values()) {
      res.write(`event: new-request\ndata: ${JSON.stringify(req)}\n\n`);
    }
    // Keepalive heartbeat every 30s to prevent Cloudflare 524 timeout
    const heartbeat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { clearInterval(heartbeat); }
    }, 30_000);
    _req.on('close', () => { aiPairingClients.delete(res); clearInterval(heartbeat); });
  });

  // ── State stream SSE endpoint (server-authority push) ──
  // Pushes full branch state on every save(), so frontend never needs to poll.
  const stateClients = new Set<express.Response>();
  let stateSeq = 0;

  app.get('/api/state-stream', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'close' });
    stateClients.add(res);
    const heartbeat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { clearInterval(heartbeat); }
    }, 30_000);
    _req.on('close', () => { stateClients.delete(res); clearInterval(heartbeat); });
  });

  // ── Broadcast helpers exposed to index.ts for cluster state changes ──
  //
  // `broadcastState()` is called automatically on every stateService.save()
  // AND manually from the cluster hot-upgrade path when in-memory config
  // changes (mode flip) without a state.json write. Other modules reach it
  // via the exported `broadcastClusterChange()` below.
  //
  // 性能（2026-06-22）：原本 onSave 每次都同步 `JSON.stringify(整个 state)`
  // （含全部分支 + 部署日志）。构建期间 deploy-log 每追加一行就 save() 一次，
  // 一秒内能触发几十次全量序列化，把单线程事件循环钉死 → 仪表盘和所有 /api/*
  // 在构建期间集体卡死（用户反复反馈的"阻塞"根因之一）。
  // 这里把广播改成"前沿即时 + 尾沿合并"节流：突发写入时最多每
  // BROADCAST_MIN_INTERVAL_MS 序列化一次，并保证突发结束后一定补发最终态。
  // SSE 客户端在 200ms 内收敛到最新状态，肉眼无感，但事件循环不再被烤糊。
  const BROADCAST_MIN_INTERVAL_MS = 200;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let broadcastPending = false;
  let lastBroadcastAt = 0;

  function broadcastState(): void {
    if (stateClients.size === 0) return;
    const sinceLast = Date.now() - lastBroadcastAt;
    // 前沿：距上次广播已超过最小间隔且没有挂起的定时器 → 立即发，单次变更零延迟。
    if (!broadcastTimer && sinceLast >= BROADCAST_MIN_INTERVAL_MS) {
      doBroadcastState();
      return;
    }
    // 冷却期内：标记脏 + 安排一次尾沿补发，把突发期的中间态合并掉。
    broadcastPending = true;
    if (!broadcastTimer) {
      const wait = Math.max(0, BROADCAST_MIN_INTERVAL_MS - sinceLast);
      broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        if (broadcastPending) {
          broadcastPending = false;
          doBroadcastState();
        }
      }, wait);
      broadcastTimer.unref?.();
    }
  }

  function doBroadcastState(): void {
    if (stateClients.size === 0) return;
    timeMainThreadSection('sse.state.broadcast', broadcastStateNow);
  }

  function broadcastStateNow(): void {
    lastBroadcastAt = Date.now();
    const state = deps.stateService.getState();

    // ── Populate embedded master's runningContainers from local state ──
    //
    // Embedded master doesn't heartbeat to itself, so node.runningContainers
    // is always undefined for the master. But we need an accurate count
    // for the cluster capacity math — otherwise the popover shows "master:
    // 0/186 containers" even while 14 containers are running locally.
    //
    // Walk local branches, sum up services with status=running where the
    // branch isn't explicitly dispatched to a remote executor, and stamp
    // that count on the embedded master entry right before serialization.
    if (deps.registry) {
      const execs = state.executors || {};
      for (const node of Object.values(execs)) {
        if (node.role !== 'embedded') continue;
        let localRunning = 0;
        for (const b of Object.values(state.branches || {})) {
          // Skip branches owned by a remote executor — they're counted
          // via that executor's own heartbeat.
          if (isRemoteExecutorOwned(b.executorId)) continue;
          for (const svc of Object.values(b.services || {})) {
            if (svc?.status === 'running') localRunning++;
          }
        }
        node.runningContainers = localRunning;
      }
    }

    // Include executors + mode + capacity so the Dashboard can react to
    // cluster changes without extra polls. `cdsMode` is read from the
    // live config (which may have been hot-switched by onFirstRegister).
    //
    // `schedulerEnabled` echoes the runtime flag so the capacity popover's
    // toggle stays in sync across browser tabs after a PUT /api/scheduler/enabled
    // call (otherwise tab B would still show the old state until reload).
    const data = JSON.stringify({
      seq: ++stateSeq,
      // Redact branch-local extra-service env before broadcasting (Codex P1 "Redact extraProfiles
      // before state-stream broadcasts"): branch list / SSE paths mask via branchForView, but this
      // full-state broadcaster serialized raw branches, so any /api/state-stream subscriber could
      // receive extraProfiles.env secrets after a save. Route through the shared SSOT masker.
      branches: Object.values(state.branches).map(maskBranchExtraProfilesEnv),
      defaultBranch: state.defaultBranch,
      // Cluster state — frontend uses these to update header + branch
      // placement + cluster modal without needing another /api/config call.
      mode: deps.config.mode,
      executors: Object.values(state.executors || {}),
      capacity: deps.registry ? deps.registry.getTotalCapacity() : null,
      schedulerEnabled: deps.schedulerService ? deps.schedulerService.isEnabled() : false,
    });
    for (const client of stateClients) {
      try { client.write(`data: ${data}\n\n`); } catch { stateClients.delete(client); }
    }
  }
  (app as unknown as { broadcastState?: () => void }).broadcastState = broadcastState;

  deps.stateService.onSave(broadcastState);

  // ── Activity stream SSE endpoint ──
  app.get('/api/activity-stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.writeHead(200, { 'Cache-Control': 'no-cache', Connection: 'close' });
    res.flushHeaders();
    activityClients.add(res);
    // Send buffered history
    const afterSeq = parseInt(req.query.afterSeq as string) || 0;
    for (const event of activityBuffer) {
      if (event.id > afterSeq) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    }
    const heartbeat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { clearInterval(heartbeat); }
    }, 30_000);
    req.on('close', () => { activityClients.delete(res); clearInterval(heartbeat); });
  });

  // ── Proxy log (全局转发日志) ──
  //
  // 顶部诊断面板用。排查「页面正常但 API 502 没日志」时：
  //   GET /api/proxy-log        一次性拿最近 500 条环形缓冲
  //   GET /api/proxy-log/stream SSE 实时订阅
  //
  // 为什么独立于 activity-stream：activity 只记 CDS 自己的 /api/* 调用，
  // 转发层（worker port）的 502 / upstream-error / no-branch-match 不在里面，
  // 这些才是「服务器日志为空」时用户最需要看到的。
  const proxyLogClients = new Set<express.Response>();
  deps.proxyService.setOnProxyLog((evt) => {
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const client of proxyLogClients) {
      try { client.write(payload); } catch { proxyLogClients.delete(client); }
    }
  });
  app.get('/api/proxy-log', (req, res) => {
    const all = deps.proxyService.getProxyLog();
    const afterSeq = parseInt(req.query.afterSeq as string) || 0;
    const events = afterSeq > 0 ? all.filter(e => e.id > afterSeq) : all;
    const order = req.query.order === 'asc' ? 'asc' : 'desc';
    const ordered = afterSeq > 0 || order === 'asc' ? events : [...events].reverse();
    res.json({ events: ordered, total: all.length, maxId: all.length > 0 ? all[all.length - 1].id : 0 });
  });
  app.get('/api/proxy-log/stream', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'close' });
    proxyLogClients.add(res);
    const afterSeq = parseInt(req.query.afterSeq as string) || 0;
    for (const evt of deps.proxyService.getProxyLog()) {
      if (evt.id > afterSeq) res.write(`data: ${JSON.stringify(evt)}\n\n`);
    }
    const heartbeat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { clearInterval(heartbeat); }
    }, 30_000);
    req.on('close', () => { proxyLogClients.delete(res); clearInterval(heartbeat); });
  });

  app.get('/api/http-logs', async (req, res) => {
    const reader = deps.httpLogStore?.findRecent;
    if (!reader) {
      res.json({ logs: [], total: 0, message: 'HTTP 持久化日志未启用；请配置 CDS_MONGO_URI，且不要设置 CDS_HTTP_LOGS_ENABLED=0。' });
      return;
    }
    const limit = Number.parseInt(String(req.query.limit || '200'), 10) || 200;
    const minStatus = Number.parseInt(String(req.query.minStatus || ''), 10) || undefined;
    const requestId = typeof req.query.requestId === 'string' ? req.query.requestId : undefined;
    const host = typeof req.query.host === 'string' ? req.query.host : undefined;
    const method = typeof req.query.method === 'string' ? req.query.method : undefined;
    const pathContains = typeof req.query.pathContains === 'string'
      ? req.query.pathContains
      : (typeof req.query.path === 'string' ? req.query.path : undefined);
    const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : undefined;
    const profileId = typeof req.query.profileId === 'string' ? req.query.profileId : undefined;
    const requestKind = parseHttpRequestKindValue(req.query.requestKind);
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const until = typeof req.query.until === 'string' ? req.query.until : undefined;
    const minDurationRaw = typeof req.query.minDurationMs === 'string' ? Number.parseInt(req.query.minDurationMs, 10) : undefined;
    const minDurationMs = Number.isFinite(minDurationRaw) ? minDurationRaw : undefined;
    const sortRaw = typeof req.query.sort === 'string' ? req.query.sort : undefined;
    const sort = sortRaw === 'duration' ? 'duration' : 'recent';
    const layerRaw = typeof req.query.layer === 'string' ? req.query.layer : undefined;
    const layer = layerRaw === 'master' || layerRaw === 'master-proxy' || layerRaw === 'forwarder'
      ? layerRaw
      : undefined;
    const logs = await reader.call(deps.httpLogStore, {
      limit,
      requestId,
      host,
      layer,
      minStatus,
      method,
      pathContains,
      branchId,
      profileId,
      requestKind,
      since,
      until,
      minDurationMs,
      sort,
    });
    res.json({ logs, total: logs.length });
  });

  app.get('/api/http-logs/active', async (req, res) => {
    const reader = deps.httpLogStore?.findActive;
    if (!reader) {
      res.json({
        ok: false,
        disabled: true,
        active: [],
        total: 0,
        message: 'HTTP active 请求表未启用；当前日志 sink 不支持 findActive。',
      });
      return;
    }
    const limit = Number.parseInt(String(req.query.limit || '200'), 10) || 200;
    const minAgeRaw = typeof req.query.minAgeMs === 'string' ? Number.parseInt(req.query.minAgeMs, 10) : undefined;
    const minAgeMs = Number.isFinite(minAgeRaw) ? minAgeRaw : undefined;
    const sortRaw = typeof req.query.sort === 'string' ? req.query.sort : undefined;
    const filter: HttpActiveRequestFilter = {
      limit,
      requestId: typeof req.query.requestId === 'string' ? req.query.requestId : undefined,
      host: typeof req.query.host === 'string' ? req.query.host : undefined,
      layer: parseHttpLogLayer(req.query.layer),
      method: typeof req.query.method === 'string' ? req.query.method : undefined,
      pathContains: typeof req.query.pathContains === 'string'
        ? req.query.pathContains
        : (typeof req.query.path === 'string' ? req.query.path : undefined),
      branchId: typeof req.query.branchId === 'string' ? req.query.branchId : undefined,
      profileId: typeof req.query.profileId === 'string' ? req.query.profileId : undefined,
      requestKind: parseHttpRequestKindValue(req.query.requestKind),
      minAgeMs,
      sort: sortRaw === 'started' ? 'started' : 'age',
    };
    const active = await collectActiveHttpRequests(deps.httpLogStore, filter, {
      excludeRequestId: String(res.locals.cdsRequestId || ''),
    });
    res.json({
      ok: true,
      disabled: false,
      active,
      total: active.length,
      generatedAt: new Date().toISOString(),
    });
  });

  app.get('/api/http-logs/slow', async (req, res) => {
    const reader = deps.httpLogStore?.findRecent;
    if (!reader) {
      res.json({
        ok: false,
        disabled: true,
        sampleSize: 0,
        total: 0,
        endpoints: [],
        message: 'HTTP 持久化日志未启用；请配置 CDS_MONGO_URI，且不要设置 CDS_HTTP_LOGS_ENABLED=0。',
      });
      return;
    }
    const sampleRaw = Number.parseInt(String(req.query.sample || req.query.limit || '1000'), 10) || 1000;
    const sample = Math.max(1, Math.min(sampleRaw, 5000));
    const topRaw = Number.parseInt(String(req.query.top || '20'), 10) || 20;
    const top = Math.max(1, Math.min(topRaw, 100));
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    if (since && Number.isNaN(Date.parse(since))) {
      res.status(400).json({ error: 'invalid_since', message: 'since must be an ISO timestamp' });
      return;
    }
    const until = typeof req.query.until === 'string' ? req.query.until : undefined;
    if (until && Number.isNaN(Date.parse(until))) {
      res.status(400).json({ error: 'invalid_until', message: 'until must be an ISO timestamp' });
      return;
    }
    const includeNoise = req.query.includeNoise === '1' || req.query.includeNoise === 'true';
    const layerRaw = typeof req.query.layer === 'string' ? req.query.layer : undefined;
    const layer = layerRaw === 'master' || layerRaw === 'master-proxy' || layerRaw === 'forwarder'
      ? layerRaw
      : undefined;
    const minDurationRaw = typeof req.query.minDurationMs === 'string' ? Number.parseInt(req.query.minDurationMs, 10) : undefined;
    const minDurationMs = Number.isFinite(minDurationRaw) ? minDurationRaw : undefined;
    const sort = req.query.sort === 'recent' ? 'recent' : 'duration';
    const rawLogs = await reader.call(deps.httpLogStore, {
      limit: sample,
      since,
      until,
      layer,
      method: typeof req.query.method === 'string' ? req.query.method : undefined,
      minStatus: typeof req.query.minStatus === 'string' ? Number.parseInt(req.query.minStatus, 10) || undefined : undefined,
      minDurationMs,
      requestKind: parseHttpRequestKindValue(req.query.requestKind),
      pathContains: typeof req.query.pathContains === 'string'
        ? req.query.pathContains
        : (typeof req.query.path === 'string' ? req.query.path : undefined),
      sort,
    });
    const logs = includeNoise ? rawLogs : rawLogs.filter((log) => !isNoiseHttpLog(log));
    const endpoints = summarizeSlowHttpLogs(logs).slice(0, top);
    res.json({
      ok: true,
      disabled: false,
      includeNoise,
      sort,
      sampleSize: rawLogs.length,
      filteredSampleSize: logs.length,
      noiseExcludedCount: rawLogs.length - logs.length,
      total: endpoints.length,
      window: {
        newest: rawLogs[0]?.ts || null,
        oldest: rawLogs[rawLogs.length - 1]?.ts || null,
      },
      endpoints,
    });
  });

  app.get('/api/perf/overview', async (req, res) => {
    const reader = deps.httpLogStore?.findRecent;
    if (!reader) {
      res.json({
        ok: false,
        disabled: true,
        message: 'HTTP 持久化日志未启用；请配置 CDS_MONGO_URI，且不要设置 CDS_HTTP_LOGS_ENABLED=0。',
      });
      return;
    }
    const sampleRaw = Number.parseInt(String(req.query.sample || req.query.limit || '1000'), 10) || 1000;
    const sample = Math.max(1, Math.min(sampleRaw, 5000));
    const topRaw = Number.parseInt(String(req.query.top || '10'), 10) || 10;
    const top = Math.max(1, Math.min(topRaw, 50));
    const recentLogs = await reader.call(deps.httpLogStore, { limit: sample, sort: 'recent' });
    const durationLogs = await reader.call(deps.httpLogStore, { limit: sample, sort: 'duration' });
    const active = await collectActiveHttpRequests(deps.httpLogStore, { limit: 200, sort: 'age' }, {
      excludeRequestId: String(res.locals.cdsRequestId || ''),
    });
    const logs = recentLogs;
    const normalLogs = logs.filter((log) => !isNoiseHttpLog(log));
    const noiseLogs = logs.filter(isNoiseHttpLog);
    const errorLogs = logs.filter((log) => log.status >= 500);
    const durationNormalLogs = durationLogs.filter((log) => !isNoiseHttpLog(log));
    const recentSelfUpdateTimings = deps.stateService.getSelfUpdateHistory(20).map((record) => ({
      ts: record.ts,
      branch: record.branch,
      fromSha: record.fromSha,
      toSha: record.toSha,
      status: record.status,
      timingVersion: record.timingVersion,
      startedAt: record.startedAt,
      durationMs: record.durationMs,
      readyAt: record.readyAt,
      handoffMs: record.handoffMs,
      totalElapsedMs: record.totalElapsedMs,
      updateMode: record.updateMode,
      timings: record.timings,
      error: record.error,
    }));
    res.json({
      ok: true,
      disabled: false,
      sampleSize: logs.length,
      durationSampleSize: durationLogs.length,
      noiseCount: noiseLogs.length,
      window: {
        newest: logs[0]?.ts || null,
        oldest: logs[logs.length - 1]?.ts || null,
      },
      slowEndpoints: summarizeSlowHttpLogs(durationNormalLogs).slice(0, top),
      slowByKind: {
        userTraffic: summarizeSlowHttpLogs(filterHttpLogsByKind(durationNormalLogs, 'user-traffic')).slice(0, top),
        controlPlane: summarizeSlowHttpLogs(filterHttpLogsByKind(durationNormalLogs, 'control-plane')).slice(0, top),
        deploy: summarizeSlowHttpLogs(filterHttpLogsByKind(durationLogs, 'deploy')).slice(0, top),
        containerOp: summarizeSlowHttpLogs(filterHttpLogsByKind(durationLogs, 'container-op')).slice(0, top),
        polling: summarizeSlowHttpLogs(filterHttpLogsByKind(durationLogs, 'polling')).slice(0, top),
        sse: summarizeSlowHttpLogs(filterHttpLogsByKind(durationLogs, 'sse')).slice(0, top),
      },
      activeRequests: active,
      activeSummary: summarizeActiveHttpRequests(active),
      frequentEndpoints: summarizeFrequentHttpLogs(normalLogs).slice(0, top),
      errorEndpoints: summarizeSlowHttpLogs(errorLogs).slice(0, top),
      noiseEndpoints: summarizeFrequentHttpLogs(noiseLogs).slice(0, top),
      recentSelfUpdateTimings,
    });
  });

  app.get('/api/server-events', async (req, res) => {
    const reader = deps.serverEventLogStore?.findRecent;
    if (!reader) {
      res.json({
        ok: false,
        disabled: true,
        events: [],
        total: 0,
        message: '服务器事件日志未启用；请配置 CDS_MONGO_URI，且不要设置 CDS_SERVER_EVENT_LOGS_ENABLED=0。',
      });
      return;
    }
    const limitRaw = Number.parseInt(String(req.query.limit || '200'), 10) || 200;
    const limit = Math.max(1, Math.min(limitRaw, 1000));
    const source = typeof req.query.source === 'string' ? req.query.source : undefined;
    let projectId = typeof req.query.projectId === 'string' ? req.query.projectId : undefined;
    if (source === ARTIFACT_VERIFICATION_SOURCE || source === 'api-incidents' || source === 'preview-retention') {
      const caller = req as express.Request & Parameters<typeof assertProjectAccess>[0];
      projectId ||= caller.cdsProjectKey?.projectId;
      if (!projectId && Array.isArray(caller.cdsAccess?.access.projects)) {
        res.status(403).json({ error: 'project_required', message: '请指定授权范围内的项目以读取操作日志。' });
        return;
      }
      const denied = assertProjectAccess(caller, projectId);
      if (denied) {
        res.status(denied.status).json(denied.body);
        return;
      }
    }
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const before = typeof req.query.before === 'string' ? req.query.before : undefined;
    if (since && Number.isNaN(Date.parse(since))) {
      res.status(400).json({ error: 'invalid_since', message: 'since must be an ISO timestamp' });
      return;
    }
    if (before && Number.isNaN(Date.parse(before))) {
      res.status(400).json({ error: 'invalid_before', message: 'before must be an ISO timestamp' });
      return;
    }
    const categoryRaw = typeof req.query.category === 'string' ? req.query.category : undefined;
    const category = categoryRaw === 'container' || categoryRaw === 'docker' || categoryRaw === 'system'
      ? categoryRaw as ServerEventCategory
      : undefined;
    const severityRaw = typeof req.query.severity === 'string' ? req.query.severity : undefined;
    const severity = severityRaw === 'info' || severityRaw === 'warn' || severityRaw === 'error'
      ? severityRaw as ServerEventSeverity
      : undefined;
    const minSeverityRaw = typeof req.query.minSeverity === 'string' ? req.query.minSeverity : undefined;
    const minSeverity = minSeverityRaw === 'info' || minSeverityRaw === 'warn' || minSeverityRaw === 'error'
      ? minSeverityRaw as ServerEventSeverity
      : undefined;
    const events = await reader.call(deps.serverEventLogStore, {
      limit,
      category,
      severity,
      minSeverity,
      source,
      action: typeof req.query.action === 'string' ? req.query.action : undefined,
      containerName: typeof req.query.containerName === 'string' ? req.query.containerName : undefined,
      branchId: typeof req.query.branchId === 'string' ? req.query.branchId : undefined,
      profileId: typeof req.query.profileId === 'string' ? req.query.profileId : undefined,
      projectId,
      requestId: typeof req.query.requestId === 'string' ? req.query.requestId : undefined,
      operationId: typeof req.query.operationId === 'string' ? req.query.operationId : undefined,
      operationKind: typeof req.query.operationKind === 'string' ? req.query.operationKind : undefined,
      operationTrigger: typeof req.query.operationTrigger === 'string' ? req.query.operationTrigger : undefined,
      operationActor: typeof req.query.operationActor === 'string' ? req.query.operationActor : undefined,
      operationSource: typeof req.query.operationSource === 'string' ? req.query.operationSource : undefined,
      commitSha: typeof req.query.commitSha === 'string' ? req.query.commitSha : undefined,
      since,
      before,
    });
    res.json({ ok: true, disabled: false, events, total: events.length });
  });

  // ── Durable control-plane mutation audit ──
  //
  // Activity stream is a live UI aid; route-specific logs are easy to miss.
  // This middleware records one persistent, queryable audit row for every
  // mutating /api request that can change CDS state or containers.
  app.use('/api', (req, res, next) => {
    if (!shouldAuditApiMutation(req)) return next();
    const start = Date.now();
    const requestId =
      (res.locals as { cdsRequestId?: string }).cdsRequestId
      || (req as any).cdsRequestId
      || crypto.randomUUID().slice(0, 8);
    (req as any).cdsRequestId = requestId;
    (res.locals as { cdsRequestId?: string }).cdsRequestId = requestId;
    res.setHeader('X-CDS-Request-Id', requestId);
    const privatePlanningPath = normalizedPrivateWorkspacePath(req.originalUrl || `/api${req.path}`);
    const suppressPreviewDetails = Boolean(privatePlanningPath) || isHostedSitePreviewRequest(req.originalUrl || `/api${req.path}`);
    const { branchId, projectId, profileId } = suppressPreviewDetails ? {} : extractApiMutationContext(req, deps);
    const suppressRequestDetails = Boolean(
      (res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails,
    );
    const actor = privatePlanningPath ? undefined : suppressRequestDetails ? 'human-admin' : resolveActorFromRequest(req);
    // Match while Express still exposes the /api-relative path. All other
    // mutation routes keep their normal audit unconditionally.
    const webhookDelivery = req.method === 'POST' && req.path === '/github/webhook';
    res.on('finish', () => {
      // Signed CI notifications with no dispatch already feed the webhook
      // counter. Keep individual audits for all failures and possible writes.
      if (webhookDelivery && isCountedCiAck(res)) return;
      const status = res.statusCode || 200;
      const severity: ServerEventSeverity = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      const fullPath = privatePlanningPath ?? redactHostedSitePreviewLog(`/api${req.path}`);
      const registry = res.locals.registryCredentialAudit;
      deps.serverEventLogStore?.record({
        category: 'system',
        severity,
        source: 'api-mutation',
        action: 'api.request.completed',
        message: `${req.method.toUpperCase()} ${fullPath} -> ${status}`,
        projectId: registry?.projectId ?? projectId,
        branchId,
        profileId,
        status: String(status),
        requestId,
        details: {
          method: req.method.toUpperCase(),
          path: fullPath,
          originalUrl: requestPathForLogs(req, res),
          status,
          durationMs: Date.now() - start,
          actor: registry?.actor ?? actor,
          ...(registry ? {
            resultCode: registry.resultCode,
            image: registry.image,
            authVersion: registry.authVersion,
            evidence: registry.evidence,
          } : {}),
          trigger: suppressRequestDetails
            ? null
            : req.headers['x-cds-trigger'] || req.headers['x-github-event'] || null,
          remoteAddr: suppressRequestDetails ? null : getRemoteAddr(req),
          userAgent: suppressRequestDetails ? null : req.headers['user-agent'] || null,
          referer: suppressRequestDetails
            ? null
            : redactHostedSitePreviewLog(String(req.headers['referer'] || req.headers['origin'] || '')) || null,
          contentLength: req.headers['content-length'] || null,
        },
      });
    });
    next();
  });

  // ── API activity tracking middleware (before routes, after auth) ──
  app.use('/api', (req, res, next) => {
    if ((res.locals as { cdsSuppressActivity?: boolean }).cdsSuppressActivity) return next();
    // Skip SSE streams and static
    if (req.path === '/activity-stream' || req.path === '/ai/pairing-stream' || req.path === '/state-stream') return next();
    // Skip dashboard auto-poll requests (X-CDS-Poll: true) — they are noise
    const isPoll = req.headers['x-cds-poll'] === 'true';
    if (isPoll) return next();
    // Skip Bridge internal polling and results — internal communication, not user-facing
    if (req.path.startsWith('/bridge/heartbeat') || req.path.startsWith('/bridge/navigate-requests/') || req.path.startsWith('/bridge/handshake-requests/') || req.path === '/bridge/result' || req.path.startsWith('/bridge/check/')) return next();

    const start = Date.now();
    const origEnd = res.end.bind(res);
    const aiSession = (req as any)._aiSession as ApprovedAiSession | undefined;
    const requestId =
      (res.locals as { cdsRequestId?: string }).cdsRequestId
      || (req as any).cdsRequestId
      || crypto.randomUUID().slice(0, 8);
    res.setHeader('X-CDS-Request-Id', requestId);

    // Capture request body for detail view (truncate to 500 chars)
    const suppressPreviewDetails = Boolean(normalizedPrivateWorkspacePath(req.originalUrl || `/api${req.path}`))
      || isHostedSitePreviewRequest(req.originalUrl || `/api${req.path}`);
    const suppressRequestDetails = Boolean(
      (res.locals as { cdsSuppressRequestDetails?: boolean }).cdsSuppressRequestDetails,
    );
    const reqBody = !suppressPreviewDetails && !suppressRequestDetails && req.body && Object.keys(req.body).length > 0
      ? JSON.stringify(req.body).slice(0, 500)
      : undefined;
    const reqQuery = !suppressPreviewDetails && !suppressRequestDetails && Object.keys(req.query).length > 0
      ? new URLSearchParams(req.query as Record<string, string>).toString()
      : undefined;

    // Extract branch ID from path for AI occupation tracking
    const branchMatch = req.path.match(/^\/branches\/([^/]+)/);
    const branchId = branchMatch ? branchMatch[1] : undefined;
    // Resolve branch tags for activity display (avoids frontend timing issues)
    const branchTags = branchId ? (deps.stateService.getBranch(branchId)?.tags ?? []) : [];

    const summarizeErrorBody = (chunk: unknown): string | undefined => {
      if (suppressPreviewDetails) return undefined;
      if ((res.statusCode || 200) < 400) return undefined;
      let text = '';
      if (typeof chunk === 'string') {
        text = chunk;
      } else if (Buffer.isBuffer(chunk)) {
        text = chunk.toString('utf8');
      }
      text = text.trim();
      if (!text) return undefined;
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const parts = ['message', 'detail', 'hint', 'error']
          .map((key) => parsed[key])
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
        if (parts.length > 0) return Array.from(new Set(parts.map((part) => part.trim()))).join(' · ').slice(0, 600);
      } catch {
        // non-JSON error page from proxy/HTML fallback
      }
      return text.replace(/\s+/g, ' ').slice(0, 600);
    };

    (res as any).end = function (...args: any[]) {
      // Routes can opt out of broadcasting to the activity stream by
      // setting `X-CDS-Suppress-Activity: 1`. Used by the GitHub
      // webhook receiver to skip noise events (check_suite,
      // workflow_run, etc.) that fire per push when the App is
      // subscribed to "all events" — otherwise the operator's
      // monitor is drowned out by ignored deliveries.
      if (res.getHeader('X-CDS-Suppress-Activity') === '1') {
        // Strip the internal signalling header before sending to the
        // client — it's a CDS internal, not something the GitHub webhook
        // delivery log needs to show.
        try { res.removeHeader('X-CDS-Suppress-Activity'); } catch { /* ignore */ }
        return origEnd(...args);
      }
      const duration = Date.now() - start;
      const fullPath = redactHostedSitePreviewLog(`/api${req.path}`);
      // Refine the label for GitHub webhook deliveries so the operator
      // can tell "push" from "check_run" / "issue_comment" / ... at a
      // glance, instead of seeing a homogeneous stream of "GitHub 推送
      // Webhook". The event name is stashed on res.locals by the
      // webhook route after signature verification.
      let label = resolveApiLabel(req.method, fullPath);
      const ghEvent = (res.locals as { cdsGithubEvent?: string }).cdsGithubEvent;
      if (ghEvent && fullPath.endsWith('/github/webhook')) {
        label = `${label} · ${ghEvent}`;
      }
      const event: ActivityEvent = {
        id: ++activitySeq,
        requestId,
        ts: new Date().toISOString(),
        method: req.method,
        path: fullPath,
        status: res.statusCode,
        duration,
        type: 'cds',
        source: aiSession ? 'ai' : 'user',
        agent: aiSession?.agentName,
        label,
        body: reqBody,
        errorSummary: summarizeErrorBody(args[0]),
        query: reqQuery,
        branchId,
        branchTags: branchTags.length ? branchTags : undefined,
        remoteAddr: (req.headers['cf-connecting-ip'] as string) || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress,
        userAgent: req.headers['user-agent'],
        referer: redactHostedSitePreviewLog(String(req.headers['referer'] || req.headers['origin'] || '')) || undefined,
      };
      broadcastActivity(event);
      if (event.status >= 400) {
        (res.locals as { cdsActivityLogged?: boolean }).cdsActivityLogged = true;
        // eslint-disable-next-line no-console
        console.warn('[api] request failed', {
          requestId: event.requestId,
          method: event.method,
          path: event.path,
          query: event.query,
          status: event.status,
          durationMs: event.duration,
          errorSummary: event.errorSummary,
          remoteAddr: event.remoteAddr,
          referer: event.referer,
          userAgent: event.userAgent,
        });
      }
      return origEnd(...args);
    };
    next();
  });

  // Instantiate the GitHub App client before project routes so private-repo
  // clone and later webhook/deploy routes share the same installation-token
  // cache and authorization behavior.
  const githubAppClient = deps.config.githubApp
    ? new GitHubAppClient({
        appId: deps.config.githubApp.appId,
        privateKey: deps.config.githubApp.privateKey,
        appSlug: deps.config.githubApp.appSlug,
      })
    : undefined;

  const agentActivity = deps.agentActivityStore ?? new MemoryAgentActivityStore();
  app.use('/api', createAgentActivityMiddleware(deps.stateService, agentActivity, resolveApiLabel));

  // API routes
  app.use('/api/bridge', createBridgeRouter({
    bridgeService: deps.bridgeService,
    stateService: deps.stateService,  // PR_C.3: 让 bridge 写 AI 占用计数 / activity log
  }));
  // Multi-project router. P4 Part 2 wires up real create/delete, so the
  // router now needs shell (for docker network commands) and config.
  // See doc/design.cds.multi-project.md.
  const publicWorkspacePreview = () => isPreviewInstance() && authMode === 'disabled'
    && !publicTicketSsoConfig(resolveSsoConfig()).enabled;
  const workspaceDemoEnabled = () => {
    const demo = deps.stateService.getProject(PREVIEW_DEMO_PROJECT_ID);
    return publicWorkspacePreview() && demo?.id === PREVIEW_DEMO_PROJECT_ID && !demo.mirror;
  };
  app.use('/api', createPreviewWorkspaceDemoRouter(workspaceDemoEnabled));
  const registryCredentials = registryStore(deps.config.repoRoot, deps.serverEventLogStore);
  app.use('/api', createRegistryCredentialsRouter({
    state: deps.stateService, store: registryCredentials, shell: deps.shell, authMode,
  }));
  app.use('/api', createProjectActivityRouter(deps));
  app.use('/api', createProjectsRouter({
    registryCredentials: isPreviewInstance() ? undefined : registryCredentials,
    workspaceDemoProject: () => publicWorkspacePreview() ? PREVIEW_DEMO_PROJECT_ID : undefined,
    stateService: deps.stateService,
    shell: deps.shell,
    config: deps.config,
    githubApp: githubAppClient,
    agentActivity,
    legacyProjectName: deps.config.repoRoot ? path.basename(deps.config.repoRoot) : 'prd_agent',
  }));
  // Pending imports — agent-authored CDS compose awaiting operator approval.
  // Mounted at /api so the nested /projects/:id/pending-import path works
  // alongside the rest of the projects router.
  app.use('/api', createPendingImportRouter({ stateService: deps.stateService }));

  // 凭据自检：免鉴权（见 isPublicAccessRequestRoute / github-auth PUBLIC_PATHS），
  // 把「未授权」拆成有效 / 已吊销 / 从未签发 / 项目前缀不符 / 查不了几种可分辨结论。
  app.use('/api', createCredentialSelfCheckRouter({ stateService: deps.stateService }));

  // 身份层：主体 / 用户级凭证 / 项目授权 / 权限总览。
  app.use('/api', createIdentityRouter({ stateService: deps.stateService, authService: authService ?? undefined, publicOrigin: passkeyOrigin }));
  if (authService) app.use('/api', createIdentityConnectionsRouter({ stateService: deps.stateService, authService, publicOrigin: passkeyOrigin }));
  // 项目初始化 —— 匿名可访问（客户拿到任何凭据之前就要能装技能）。
  // 放行清单同步在 github-auth.ts PUBLIC_PATHS 与 isPublicAccessRequestRoute。
  app.use('/api', createBootstrapRouter({
    publicBaseUrl: deps.config.publicBaseUrl,
    skillProxy: new SkillProxy({
      mapBase: process.env.CDS_MAP_BASE?.trim() || '',
      cacheDir: path.join(deps.config.repoRoot, '.cds', 'skill-cache'),
      localSkillRoots: [
        path.join(deps.config.repoRoot, '.claude', 'skills'),
        path.join(deps.config.repoRoot, '..', '.claude', 'skills'),
      ],
    }),
    // 上游必须显式指向另一个 CDS。CDS_PUBLIC_BASE_URL 是本实例自己的公网入口，
    // 不能拿来兜底，否则本地技能缺失时会递归请求自己。
    cdsUpstream: process.env.CDS_UPSTREAM?.trim() || '',
    repoRoot: deps.config.repoRoot,
  }));
  app.use('/api', createScheduledJobsRouter({
    stateService: deps.stateService,
    scheduledJobService,
    assertProjectAccess: assertProjectAccess as any,
  }));

  // 被动授权 — agent 免密发起授权申请 + 用户右下角一键批准签发授权密钥。
  // 注意 发起/轮询两个端点的 public 放行在上面的全局认证中间件里(搜 access-requests)。
  app.use('/api', createAccessRequestsRouter({
    resolveFeedbackTarget: (projectId, id, version) => designWorkspace.feedbackTarget(projectId, id, version),
    resolveDraftTarget: (projectId, topic, title) => designBoards.draftTarget(projectId, topic, title),
    stateService: deps.stateService,
    authMode,
    isSsoEnabled: () => publicTicketSsoConfig(resolveSsoConfig()).enabled,
  }));
  // 2026-05-29 项目基础设施重新同步(用户反馈:断头应用,缺 yaml resync)
  app.use('/api', createProjectInfraResyncRouter({
    shell: deps.shell,
    stateService: deps.stateService,
    containerService: deps.containerService,
    serverEventLogStore: deps.serverEventLogStore,
    config: deps.config,
    assertProjectAccess: assertProjectAccess as any,
  }));
  // 项目虚拟 cds-compose.yml 读写(配置 SSOT，2026-05-29)
  app.use('/api', createProjectComposeRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
    repoRootFallback: deps.config.repoRoot,
  }));
  // 项目迁移:配置打包复刻 + 数据迁移扫描,把项目移植到另一个 CDS 节点(2026-06-23)
  app.use('/api', createProjectMigrationRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
    authMode,
    serverEventLogStore: deps.serverEventLogStore,
  }));
  // 项目存储面板(infra named volume 大小/挂载关系，feature-emerge E7，2026-05-29)
  app.use('/api', createProjectStorageRouter({
    stateService: deps.stateService,
    shell: deps.shell,
    assertProjectAccess: assertProjectAccess as any,
  }));
  // 项目级数据库隔离（BuildProfile.dbScope 的项目设置入口 + 原子批量写，2026-09-02）
  app.use('/api', createProjectDbIsolationRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
  }));
  app.use('/api', createDbProbeRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
  }));
  app.use('/api', createMongoIndexRouter({
    stateService: deps.stateService,
    repoRoot: deps.config.repoRoot,
    assertProjectAccess: assertProjectAccess as any,
  }));
  app.use('/api', createDbLedgerRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
    repoRoot: deps.config.repoRoot,
  }));
  // Cache diagnostics / repair / cross-server migration.
  // See routes/cache.ts for why this exists (挂载失效诊断 + 换机器预热).
  app.use('/api', createCacheRouter({ stateService: deps.stateService, shell: deps.shell }));
  // E6 验收报告匿名分享：顶层 `/r/:token` 公开只读（不经登录网关，token 自鉴权）。
  // 在认证白名单里已放行 `/r/`，见上方全局网关。
  app.use('/r', createPublicReportShareRouter({ stateService: deps.stateService }));
  // WS3 MAP-KBTP peer-sync：协议端点（HMAC/配对码鉴权，已在认证白名单放行）+ 管理端点（登录态）。
  app.use('/api/peer-sync', createPeerSyncRouter({ stateService: deps.stateService }));
  app.use('/api/peer-sync', createPeerSyncAdminRouter({ stateService: deps.stateService }));
  // 注：CDS 自托管验收报告的 `/api` 路由挂载推迟到 githubAppClient 创建之后
  // （见下方），以便 E4「验收回写 PR」拿到 GitHub App 客户端。
  // ConfigSnapshot (导入/破坏性操作前自动备份) + DestructiveOperationLog (紧急撤销).
  // 见 routes/snapshots.ts 头部注释。
  app.use('/api', createSnapshotsRouter({ stateService: deps.stateService }));
  // shared-service 远程主机登记（系统级），见 routes/remote-hosts.ts 头部注释。
  app.use('/api', createRemoteHostsRouter({
    stateService: deps.stateService,
    containerService: deps.containerService,
    config: deps.config,
    shell: deps.shell,
    refreshMapConnectionOrigin: (req, projectId) => clusterIdentity.refreshMapConnectionOrigin(req, projectId),
    registerResourceShutdown: deps.registerResourceShutdown,
    serverEventLogStore: deps.serverEventLogStore,
  }));
  // 自更新排空窗口闸（app 级，Codex PR #1273 P1）。
  //
  // 必须挂在**所有**会产出写操作的路由器之前，且判定走 deploy-drain 的
  // isDrainBlockedPath 这一个源：此前它只是 branches 路由器里的一段中间件，
  // 而生产发布在另一个路由器（/releases/*）里，从来不经过它——排空最后一次轮询
  // 之后仍能开启一次新发布，然后被重启把 SSH 拦腰砍断。
  app.use('/api', (req, res, next) => {
    if (!isDrainBlockedPath(req.method, req.path)) { next(); return; }
    // Let already accepted, authenticated queued work drain to completion.
    if (pendingReplayGate.isTrusted(req)) { next(); return; }
    const draining = selfUpdateDrainBlockReason(Date.now());
    if (!draining) { next(); return; }
    res.setHeader('Retry-After', '60');
    res.status(503).json({ error: 'self_update_draining', message: draining });
  });

  const releaseSourceRoot = (projectId: string): string | undefined => {
    try { return deps.stateService.getProjectSourceRoot(projectId, deps.config.repoRoot)?.trim() || undefined; } catch { return undefined; }
  };
  app.use('/api', createReleaseGovernanceRouter(deps.stateService, releaseGovernance));
  app.use('/api', createReleasesRouter({
    history: releaseHistory,
    shell: deps.shell,
    stateService: deps.stateService,
    config: deps.config,
    // 与定时调度器共用同一个实例：settling 期的在途句柄只存在于实例内存里，
    // 分两个实例等于两侧互相看不见对方的在途发布。见 ReleasesRouterDeps.releaseService。
    releaseService,
    commitClock: releaseCommitClock,
    orderStore: releaseOrderStore,
  }));
  app.use('/api', createReleaseHubRouter({
    state: deps.stateService, orders: releaseOrders, releases: releaseService, governance: releaseGovernance, archive: releaseLogArchive, clock: releaseCommitClock,
    rail: new ReleaseCommitRailReader({ repoRootResolver: releaseSourceRoot, shell: deps.shell }),
    versions: new ReleaseVersionReader(releaseSourceRoot, deps.shell), previewConfig: deps.config,
  }));
  // CDS 配对连接（系统级），见 routes/cds-system-connections.ts。
  app.use('/api', createCdsSystemConnectionsRouter({
    stateService: deps.stateService,
    config: deps.config,
    clusterIdentity,
  }));
  // CDS 网络拓扑（系统级，B'.6），见 routes/cds-system-topology.ts + services/topology-aggregator.ts。
  // 所有 IO（nginx-conf 文件 / forwarder 探测 / admin daemon 探测 / docker discover）
  // 都注入到 aggregator，单测可以全 mock。
  const topologyAggregator = createTopologyAggregator({
    readDomainsConfig: () => {
      const raw = process.env.CDS_ROOT_DOMAINS || '';
      return raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
    },
    readProjects: () => {
      // RoutingRule 顶层挂在 CdsState.routingRules,通过 projectId 关联到 project。
      // 聚合时把每个项目附上自己的 rules,aggregator 才能直接消费。
      try {
        const projs = deps.stateService.getProjects?.() || [];
        const rules = deps.stateService.getRoutingRules?.() || [];
        return projs.map(p => ({
          id: p.id,
          routingRules: rules
            .filter(r => r.projectId === p.id)
            .map(r => ({ type: r.type, match: r.match, enabled: r.enabled })),
        }));
      } catch {
        return [];
      }
    },
    readNginxConfText: () => {
      const confPath = path.resolve(
        deps.config.repoRoot || process.cwd(),
        'cds',
        'nginx',
        'cds-active-upstream.conf',
      );
      try {
        return fs.existsSync(confPath) ? fs.readFileSync(confPath, 'utf8') : '';
      } catch {
        return '';
      }
    },
    probeForwarder: async () => {
      // 没接入 fetch 实测前的兜底:用 standby controller 暴露的本地状态可推断,
      // 但更准的实现会走 http.get("http://127.0.0.1:9090/__forwarder/healthz")。
      // 这里给一个不会让网络爆的默认实现 — 失败即 healthy=false。
      try {
        const json = await httpGetJson('http://127.0.0.1:9090/__forwarder/healthz', 1500);
        const obj = json as Record<string, unknown>;
        return {
          healthy: obj.status === 'ok' || obj.status === 'degraded',
          port: 9090,
          routesCount: Number(obj.routesCount) || 0,
          routesHealthState:
            (obj.routesHealthState as 'live' | 'fallback' | 'stale' | 'unknown') ||
            'unknown',
        };
      } catch {
        return { healthy: false, port: 9090, routesCount: 0, routesHealthState: 'unknown' as const };
      }
    },
    probeAdminDaemon: async (port: number) => {
      try {
        const json = await httpGetJson(
          `http://127.0.0.1:${port}/healthz?probe=routes`,
          1000,
        );
        const obj = json as Record<string, unknown>;
        return {
          alive: obj.status === 'ok' || obj.ok === true || obj.alive === true,
          buildSha: typeof obj.buildSha === 'string' ? obj.buildSha : null,
          uptime: typeof obj.uptime === 'number' ? obj.uptime : null,
        };
      } catch {
        return { alive: false, buildSha: null, uptime: null };
      }
    },
    discoverAppContainers: async () => {
      try {
        return (await deps.containerService.discoverAppContainers()) as unknown as Map<
          string,
          { containerName: string; branchId: string; profileId: string; running: boolean; network?: string }
        >;
      } catch {
        return new Map();
      }
    },
    discoverInfraContainers: async () => {
      try {
        return (await deps.containerService.discoverInfraContainers()) as unknown as Map<
          string,
          { containerName: string; serviceId: string; running: boolean }
        >;
      } catch {
        return new Map();
      }
    },
    masterPort: deps.config.masterPort,
  });
  app.use('/api', createCdsSystemTopologyRouter({ aggregator: topologyAggregator }));
  app.use('/api', createPerceptionRouter(workspaceStateDirectory, authMode !== 'disabled'));
  const perception = process.env.CDS_PERCEPTION_TARGET && authMode !== 'disabled' ? perceptionGuard({
    directory: workspaceStateDirectory, target: process.env.CDS_PERCEPTION_TARGET, preview: isPreviewInstance(),
    notify: () => { cdsEventsBus.publish('notice.created', {}); }, outbound: getNoticeOutbound,
  }) : undefined;
  if (perception) {
    perception.monitor.start();
    deps.registerResourceShutdown?.(() => perception.monitor.stop());
  }
  app.use('/api', createHealingRouter(healing, authMode !== 'disabled', (req, candidate) => {
    const project = deps.stateService.getProject(candidate);
    return project && clusterHumanProjectAccess(req, deps.stateService, project.id) ? project.id : undefined;
  }, healingPreview && { sample: healingPreview, publicMode: publicWorkspacePreview }));
  const archive = planningMongoUri && !isPreviewInstance() && process.env.CDS_BROWSER_EVIDENCE !== '0'
    ? new ExperienceArchive(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db') : undefined;
  app.locals.browserEvidence = Boolean(archive);
  if (archive) deps.registerResourceShutdown?.(() => archive.close());
  const operations = !isPreviewInstance() && deps.registerResourceShutdown
    ? new OpsHistory(() => deps.stateService.getState(), planningMongoUri,
      process.env.CDS_MONGO_DB || 'cds_state_db', Boolean(archive), new SignalSampler(deps.config.repoRoot,controlTraffic),
      deps.serverEventLogStore) : undefined;
  if (operations) {
    if (planningMongoUri) deps.registerOpsHistoryCheck?.(since => operations.opsHistoryDegraded(since));
    operations.start();
    deps.registerResourceShutdown?.(() => operations.close());
  }
  app.use('/api', createCdsSystemDiagnosticsRouter(archive && {
    store: archive,
    currentBuild: async () => (await fs.promises.readFile(path.join(installedWebDist, '.build-sha'), 'utf8')).trim(),
  }, operations, readiness));
  // 离机备份（R2）配置入口，系统级。先实测再落盘、落盘后热生效，见 routes/cds-system-offsite-backup.ts。
  app.use('/api', createCdsSystemOffsiteBackupRouter());
  app.use('/api', createCdsSystemSealedStorageRouter({
    authMode,
    // 密钥文件位置必须与启动期 loader 使用同一 SSOT，不能跟随数据库里可
    // 热更新的 repoRoot 漂移，否则当前进程可用、重启后却找不到解密根密钥。
    envFilePath: defaultEnvFilePath,
    audit: deps.serverEventLogStore,
  }));
  app.use('/api', createDockerNetworkHealthRouter({ shell: deps.shell }));
  // 基础设施数据备份/恢复（mongodump/mongorestore/redis dump.rdb/tar）
  app.use('/api', createBackupRetentionRouter(deps.backupRetentionService));
  app.use('/api', createOwnedResourceRetentionRouter(deps.ownedResourceLifecycle, deps.stateService, deps.imageCacheGovernance, deps.config.worktreeBase));
  app.use('/api', createInfraBackupRouter({ stateService: deps.stateService, shell: deps.shell, assertProjectAccess: assertProjectAccess as any, repoRoot: deps.config.repoRoot, retention: deps.backupRetentionService }));
  app.use('/api', createInfraDataRouter({ stateService: deps.stateService, shell: deps.shell, assertProjectAccess: assertProjectAccess as any }));
  app.use('/api', createInfraCredentialRotationRouter({
    stateService: deps.stateService,
    rotationService: credentialRotationService,
    assertProjectAccess: assertProjectAccess as any,
  }));
  // 遗留 default 项目迁移（见 legacy-cleanup.ts 头部注释）
  app.use('/api', createLegacyCleanupRouter({
    stateService: deps.stateService,
    shell: deps.shell,
    worktreeBase: deps.config.worktreeBase,
  }));
  deps.worktreeService.setGitEnvProvider(async (repoRoot: string) => {
    const auth = await resolveGitAuthEnv({
      repoRoot,
      config: deps.config,
      stateService: deps.stateService,
      githubApp: githubAppClient,
    });
    return auth.env;
  });

  // ── Reconcile orphan check-runs on boot ──
  //
  // self-update / self-force-sync / crash can leave check-runs in
  // `status=in_progress` forever because the finalize() PATCH was
  // interrupted by restart. GitHub's PR Checks panel then shows every
  // commit in "pending / 准备状态" indefinitely even though CDS has
  // long since finished deploying.
  //
  // Walk every branch with a stamped checkRunId and PATCH to
  // conclusion=neutral (grey dot) the ones that aren't currently
  // building. Fire-and-forget so the server boot isn't blocked on
  // GitHub API latency.
  if (githubAppClient) {
    const runner = new CheckRunRunner({
      stateService: deps.stateService,
      githubApp: githubAppClient,
      config: deps.config,
    });
    // 启动顺序（Codex P2，PR #1235）：先按真实终态收敛（reconcileStale），再
    // 灰化真正无从判定的孤儿（reconcileOrphans）。顺序反了会让 orphans 抢先把
    // 「上面 reconcileInterrupted 刚收敛为 failed 的 run」对应的 check run 灰化
    // 并清掉 id，红灯路径永远执行不到。宽限期取 0：刚启动的进程里不存在在途
    // finalize，所有残留 id 都来自重启前，无抢跑风险。
    runner.reconcileStale({ terminalGraceMs: 0 })
      .catch((err: Error) => {
        // eslint-disable-next-line no-console
        console.warn('[check-run] startup stale reconciliation failed:', err.message);
      })
      .then(() => runner.reconcileOrphans())
      .catch((err: Error) => {
        // eslint-disable-next-line no-console
        console.warn('[check-run] startup reconciliation failed:', err.message);
      });
    // 运行期周期收敛（2026-07-23 用户反馈「check run 一直正在部署，点进去才知道失败」）：
    // DeploymentRun 被心跳收割器收敛为 failed、部署被取代、finalize PATCH 丢失等路径
    // 都不经过部署路由末尾的 finalize()，GitHub 上的 check run 会永远黄灯转圈。
    // 每 5 分钟按 run/分支真实终态补收尾（与 deployment-run 周期收割同节奏——
    // 收割器先把心跳过期的 run 收敛为 failed，本轮或下一轮这里就把红灯写回 GitHub）。
    {
      let staleSweepBusy = false;
      const staleSweep = setInterval(() => {
        if (staleSweepBusy) return;
        staleSweepBusy = true;
        runner.reconcileStale()
          .then((n) => {
            if (n > 0) {
              // eslint-disable-next-line no-console
              console.warn(`[check-run] 周期收敛：${n} 个滞留 in_progress 的 check run 已按真实终态补收尾`);
            }
          })
          .catch((err: Error) => {
            // eslint-disable-next-line no-console
            console.warn('[check-run] 周期收敛失败:', err.message);
          })
          .finally(() => { staleSweepBusy = false; });
      }, 5 * 60 * 1000);
      staleSweep.unref?.();
    }
  }

  // CDS 自托管验收报告（HTML / Markdown）。挂在全局认证网关之后，CDS 登录态即可访问。
  // githubApp 用于 E4「验收回写 PR」（check-run / PR 评论）；未配置时回写端点返回 503。
  registerReportVideoCheck(app, deps.stateService);
  app.use('/api', createReportsRouter({ stateService: deps.stateService, githubApp: githubAppClient }));
  const reviews = new CodeReviewService({
    state: deps.stateService, inputs: createCodeReviewInputs(),
    userKeys: new CodeReviewUserKeys(() => ({ ...process.env, ...deps.stateService.getCustomEnv('_global') })),
    mail: createCodeReviewMail(() => ({ ...process.env, ...deps.stateService.getCustomEnv('_global') })),
    publicBaseUrl: process.env.CDS_PUBLIC_BASE_URL || deps.config.publicBaseUrl || 'http://localhost:9900',
    ownerScope: process.env.CDS_CODE_REVIEW_OWNER || (process.env.CDS_PROJECT_ID
      ? `${process.env.CDS_PROJECT_ID}::${process.env.VITE_GIT_BRANCH || 'default'}` : 'cds-master'),
    githubToken: (projectId, githubUrl) => codeReviewGithubToken(deps.stateService.getProject(projectId), githubUrl, {
      getInstallationToken: githubAppClient ? id => githubAppClient.getInstallationToken(id) : undefined,
      getDeviceToken: userId => deps.stateService.getGithubDeviceAuth(userId)?.token,
    }),
    cdsSnapshot: async input => {
      const project = deps.stateService.getProject(input.projectId);
      const branch = deps.stateService.getBranch(input.branchId);
      if (!project || !branch || branch.projectId !== project.id || branch.branch !== input.branchName || branch.deleting || branch.mirror || project.mirror) throw new Error('所选 CDS 项目或分支已变化，请重新选择');
      const sourceRoot = (p: typeof project, b: typeof branch) => codeReviewRepositoryRoot(p, b, deps.config.repoRoot,
        deps.stateService.resolveProjectForAutoBuild(deps.config.repoRoot)?.id);
      const repoRoot = sourceRoot(project, branch), repository = project.githubRepoFullName;
      const assertCurrent = () => {
        const currentProject = deps.stateService.getProject(project.id), currentBranch = deps.stateService.getBranch(branch.id);
        if (!currentProject || !currentBranch || currentProject.mirror || currentBranch.mirror || currentBranch.projectId !== project.id
          || currentBranch.deleting || currentBranch.branch !== input.branchName || currentProject.githubRepoFullName !== repository
          || sourceRoot(currentProject, currentBranch) !== repoRoot) throw new Error('所选项目或分支已变化，已停止获取源码');
      };
      const snapshot = await deps.worktreeService.exportCodeReviewSnapshot(repoRoot, branch.branch, input.excludePatterns, { signal: input.signal, assertCurrent });
      assertCurrent();
      return { ...snapshot, sourceName: `${project.name} · ${branch.branch}` };
    },
  });
  app.use('/api', createCodeReviewsRouter({ state: deps.stateService, service: reviews }));

  const improvementStore: RevisionWindowStore<ImprovementCommit> = planningMongoUri
    ? new MongoProjectRevisionStore<ImprovementCommit>(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db',
      'cds_improvement_commits', 'id-only')
    : new FileProjectRevisionStore<ImprovementCommit>(path.join(workspaceStateDirectory, 'improvements'));
  app.use('/api', createImprovementsRouter(new ImprovementsService(improvementStore), improvementAccess, async req => {
    if (!authService) return false;
    const cookie = (name: string) => readBrowserCookie(req.headers.cookie, sessionCookieName(name, hostSessionCookies));
    if ((req as express.Request & { _cdsBasicHumanAuth?: boolean })._cdsBasicHumanAuth) {
      return !!improvementAccess(req) && authEnabled && verifyHumanSessionToken(cookie(LEGACY_SESSION_COOKIE), cdsUser!, browserPassword(), sessionTtlMs);
    }
    const session = await authService.validateSession(cookie(GH_SESSION_COOKIE) ?? null, { renew: false });
    return !!session && !!improvementAccess(req) && session.user.id === verifiedHumanAccountId(req)
      && isSystemAdministrator(session.user) === isHumanSystemOwner(req);
  }));

  // 持续优化：转发时自动计时，所有项目、所有分支默认都有，不需要任何配置。
  const speedStore = deps.speedStore ?? new MemorySpeedStore(false);
  // CDS 自己也当一个系统记，每次更新重启就是一次新部署。
  const selfSpeed = { projectId: SELF_PROJECT_ID, branch: 'main', deployedAt: Math.round(Date.now() - process.uptime() * 1000) };
  const speedBranches = () => [{ id: SELF_PROJECT_ID, ...selfSpeed }, ...deps.stateService.getAllBranches().filter(b => !b.mirror)
    .map(b => ({ id: b.id, projectId: b.projectId || 'default', branch: b.branch, ...(b.githubCommitSha ? { commit: b.githubCommitSha } : {}),
      ...(b.lastDeployAt ? { deployedAt: Date.parse(b.lastDeployAt) || 0 } : {}) }))];
  speedStore.branchInfo = id => {
    if (id === SELF_PROJECT_ID) return selfSpeed;
    const b = deps.stateService.getBranch(id);
    return b && !b.mirror ? { projectId: b.projectId || 'default', branch: b.branch, ...(b.githubCommitSha ? { commit: b.githubCommitSha } : {}) } : undefined;
  };
  const speedService = new SpeedService(speedStore, speedBranches);
  if (deps.speedStore && clusterIdentity.getConfig()?.role !== 'member') {
    const stopAdoption = speedService.startAdoption();
    app.once('close', stopAdoption);
    deps.registerResourceShutdown?.(async () => stopAdoption());
  }
  const speedAccess = (req: express.Request, projectId: string) => {
    const project = deps.stateService.getProject(projectId);
    const actor = authMode === 'disabled' ? undefined : resolveEngineeringPlanningAccess(req, deps.stateService, projectId);
    // 全局钥匙和其他只读接口一样，按它的项目范围放行，智能体拿哪把钥匙都能读报告；改归类仍只有人能做。
    const auth = req as express.Request & { cdsAccess?: { keyId: string; access: AgentKeyAccess }; _aiSession?: { id?: string } };
    const machine = !!(auth.cdsAccess || auth._aiSession?.id === 'static') && !assertProjectAccess(auth, projectId);
    if (!project || project.mirror || (authMode !== 'disabled' && !machine && !actor?.permissions.includes('read'))) return { read: null, write: false };
    const sites = [...separateSites(deps.stateService.getBuildProfilesForProject(project.id)).values()];
    return { read: { id: project.id, name: project.aliasName || project.name, ...(sites.length ? { sites } : {}) }, write: authMode === 'disabled' || actor?.kind === 'human' };
  };
  const reports = monitorMemoryReport(
    (projects, includeHost, global, period) => readMemoryProgress(projects,includeHost,global,
      () => deps.stateService.getAllBranches(),period,operations,deps.schedulerService),
    () => deps.stateService.getProjects().filter(p => !p.mirror).map(p => p.id), !!operations, deps.serverEventLogStore);
  deps.registerMemoryReportCheck?.(reports.healthy);
  app.use('/api', createSpeedRouter({
    service: speedService,
    memory: reports.memory,
    projects: req => deps.stateService.getProjects().flatMap(p => speedAccess(req, p.id).read ?? []),
    access: speedAccess,
    canEditStandards: req => authMode === 'disabled' || isHumanSystemOwner(req),
    host: req => deps.config.publicBaseUrl || process.env.CDS_PUBLIC_BASE_URL || `${req.protocol}://${req.get('host') ?? 'localhost'}`,
  }));

  const planningStore: EngineeringPlanningStore = deps.engineeringPlanningStore ?? (planningMongoUri
    ? new MongoEngineeringPlanningStore(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db')
    : new FileEngineeringPlanningStore(path.join(path.dirname(deps.stateFile ?? path.join(deps.config.repoRoot, '.cds', 'state.json')), 'engineering-planning')));
  let designWorkspace: DesignWorkspaceService;
  const planning = new EngineeringPlanningService(planningStore, undefined, {
    repositoryFor: (projectId) => deps.stateService.getProject(projectId)?.githubRepoFullName,
    previewFor: createPlanningPreviewResolver(deps.stateService, deps.config),
    defaultBranchFor: (projectId) => deps.stateService.getDefaultBranchFor(projectId),
    fileAnchorProbe: createPlanningFileAnchorProbe(projectId => {
      const project = deps.stateService.getProject(projectId);
      return project && !project.mirror ? deps.stateService.getProjectSourceRoot(projectId, deps.config.repoRoot) : undefined;
    }),
  }, projectId => designWorkspace.planningLinks(projectId), {
    branchesFor: (projectId) => {
      const gitDefault = deps.stateService.getProject(projectId)?.gitDefaultBranch?.trim();
      const defaultBranch = deps.stateService.getDefaultBranchFor(projectId);
      return deps.stateService.getBranchesForProject(projectId)
        .filter(b => !b.mirror && !b.deleting && !b.archive)
        .map(b => ({
          id: b.id,
          branch: b.branch,
          label: (b.notes && b.notes.trim()) || b.branch,
          status: b.status,
          isDefault: Boolean((gitDefault && b.branch === gitDefault) || b.branch === defaultBranch || b.id === defaultBranch),
          updatedAt: b.lastAccessedAt || b.createdAt,
        }));
    },
    defaultGitBranchFor: (projectId) => {
      const project = deps.stateService.getProject(projectId);
      if (project?.gitDefaultBranch?.trim()) return project.gitDefaultBranch.trim();
      const defaultIdOrName = deps.stateService.getDefaultBranchFor(projectId);
      if (!defaultIdOrName) return undefined;
      const matched = deps.stateService.getBranchesForProject(projectId)
        .find(b => b.id === defaultIdOrName || b.branch === defaultIdOrName);
      return matched?.branch ?? defaultIdOrName;
    },
    designEntryFor: (projectId, designId) => designWorkspace.planningDesignEntry(projectId, designId),
    publicOrigin: () => deps.config.publicBaseUrl || process.env.CDS_PUBLIC_BASE_URL || undefined,
  });
  lookupPlanningPreview = (projectId, number) => planning.pullRequestPreview(projectId, number);
  const previewPolicyDecision = async (projectId: string) => {
    const { items } = await planning.decisions(projectId, planningPreviewDecisionSubject);
    return items.find(item => item.status === 'accepted');
  };
  lookupPreviewDecision = async client => {
    const decision = await previewPolicyDecision(client.projectId);
    return decision ? planningDecisionHref(client.projectId, decision.id) : undefined;
  };
  app.use('/api', createEngineeringPlanningRouter({
    service: planning,
    resolveAccess: (req, projectId) => resolveEngineeringPlanningAccess(req, deps.stateService, projectId),
    resolvePreviewEntry: async (projectId, number, requestedPath, actor) => {
      const preview = await planning.pullRequestPreview(projectId, number);
      if (!preview || preview.status !== 'ready' || !preview.url || !preview.branchId) return { projectId, state: preview?.status ?? 'unavailable' };
      const root = new URL(preview.url);
      const path = previewReturnPath(requestedPath ?? preview.path ?? root.pathname, root.pathname);
      if (!path) rejectPlanning(400, 'invalid', '预览入口不在该分支地址范围内');
      const env = deps.stateService.getCustomEnvScope(preview.branchId);
      const client = await previewAccess.client(env.CDS_PREVIEW_SSO_CLIENT_ID);
      if (client && client.projectId === projectId && client.pullRequest === number && actor.kind === 'human') {
        const start = new URL('/api/auth/sso/start', client.origin);
        start.searchParams.set('redirect', path);
        return { projectId, branchId: preview.branchId, state: 'ready', url: start.href, commit: preview.commit };
      }
      return { projectId, branchId: preview.branchId, state: 'native-login', url: new URL(path, root).href, commit: preview.commit };
    },
    resolveChanges: async (projectId, branchId, includeArchive) => {
      if (branchId) {
        const branch = deps.stateService.getBranch(branchId);
        if (!branch || branch.mirror || (branch.projectId || 'default') !== projectId) {
          rejectPlanning(404, 'not_found', '没有可访问的分支变更记录');
        }
      }
      const runs = deps.stateService.getDeploymentRuns({ projectId, branchId, status: 'running' });
      deps.stateService.recordEnvironmentAuditEffects(
        runs.slice().sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? '')),
      );
      const policyKeys = branchId ? (await previewPolicyDecision(projectId))?.appliesTo
        ?.filter(item => item.kind === 'config').map(item => item.ref) : undefined;
      const facts = environmentAuditFacts(deps.stateService, projectId, branchId, includeArchive, policyKeys ? new Set(policyKeys) : undefined);
      return { projectId, branchId, facts };
    },
  }));
  const designStore: ProjectRevisionStore<DesignWorkspaceCommit> = planningMongoUri
    ? new MongoDesignWorkspaceStore(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db', 'cds_design_workspace_commits')
    : new FileProjectRevisionStore<DesignWorkspaceCommit>(path.join(
      path.dirname(deps.stateFile ?? path.join(deps.config.repoRoot, '.cds', 'state.json')), 'design-workspace'));
  const designBoardStore: ProjectRevisionStore<DesignBoardCommit> = planningMongoUri
    ? new MongoDesignBoardStore(planningMongoUri, process.env.CDS_MONGO_DB || 'cds_state_db', 'cds_design_board_commits')
    : new FileProjectRevisionStore<DesignBoardCommit>(path.join(
      path.dirname(deps.stateFile ?? path.join(deps.config.repoRoot, '.cds', 'state.json')), 'design-boards'));
  const installedWebDist = path.join(deps.config.repoRoot, 'cds', 'web', 'dist');
  const isolatedDesignBrowser = !isPreviewInstance() && clusterIdentity.getConfig()?.role !== 'member'
    && fs.existsSync(path.join(installedWebDist, '.build-sha'));
  const resolveDesignBrowserImage = async () => {
    const cwd = deps.config.repoRoot;
    const sha = await fs.promises.readFile(path.join(installedWebDist, '.build-sha'), 'utf8').catch(() => '');
    if (!sha || deps.stateService.getActiveSelfUpdate()) return undefined;
    const origin = await deps.shell.exec('git remote get-url origin', { cwd, timeout: 3000 });
    const image = origin.exitCode === 0 && computeCdsPrebuiltImageRef(parseGitHubRepoFullName(origin.stdout), sha);
    return image ? image.replace('/cds-dist:', '/cds-design-cover:') : undefined;
  };
  const designBoards = new DesignBoardService(designBoardStore, {
    readDesigns: (projectId, actor) => designWorkspace.designEntries(projectId, actor),
    allowedAgentFolders: (projectId, actor) => designWorkspace.allowedFoldersForAgent(projectId, actor),
    knownProjects: () => deps.stateService.getProjects().map(project => project.id),
    resolveJointProjectIds: projectId => resolveJointBoardStorageSlots(deps.stateService, projectId),
    promoteBrief: (projectId, actor, input) => designWorkspace.promoteBoardFrameBrief(projectId, actor, input),
    coverCacheDir: path.join(
      path.dirname(deps.stateFile ?? path.join(deps.config.repoRoot, '.cds', 'state.json')),
      'design-board-covers',
    ),
    serverEventLogStore: deps.serverEventLogStore,
    ...(isolatedDesignBrowser ? { renderSnapshot: createDesignBoardSnapshotContainer(deps.shell, resolveDesignBrowserImage) } : {}),
  });
  designBoardsRef = designBoards;
  const siteContains = new Map<string, ReturnType<typeof createCommitContainment>>();
  const remoteSiteContains = createDesignGitHubAncestry(deps.stateService, githubAppClient, undefined, deps.serverEventLogStore);
  const pullRequestMerges = createPullRequestMerges({ recorded: (projectId, numbers) => planning.mergedPullRequests(projectId, numbers),
    read: releaseMergeBackReader(deps.stateService, githubAppClient, undefined, deps.serverEventLogStore) });
  designWorkspace = new DesignWorkspaceService(designStore, {
    boards: designBoards,
    readOnlyExample: projectId => {
      if (projectId !== PREVIEW_DEMO_PROJECT_ID || !isPreviewInstance()) return;
      const project = deps.stateService.getProject(projectId);
      return project?.id === projectId && !project.mirror ? navigationExample() : undefined;
    },
    activity: agentActivity,
    shipping: createDesignShippingLookup({
      merges: pullRequestMerges,
      paths: createDesignPullRequestPaths(deps.stateService, githubAppClient, undefined, deps.serverEventLogStore),
      cdsAt: sha => {
        const update = deps.stateService.getSelfUpdateHistory(20)
          .find(row => row.status === 'success' && row.toSha && sha.startsWith(row.toSha.toLowerCase()));
        return selfUpdateCompletionAt(update);
      },
      production: projectId => readDesignProductionRelease(deps.stateService, projectId),
      applicationRoots: projectId => deps.stateService.getBuildProfiles().filter(profile => profile.projectId === projectId)
        .flatMap(profile => [profile.workDir, ...(profile.buildScope ?? [])])
        .map(scope => scope.replace(/^\.\//, '').split('/')[0]).filter(root => /^[a-z0-9][a-z0-9_-]*$/i.test(root)),
      contains: async (projectId, commit, deployed, mergedAt) => {
        const cwd = resolveReleaseRepository(projectId) ?? deps.config.repoRoot;
        const project = deps.stateService.getProject(projectId);
        const repo = parseGitHubRepoFullName(project?.githubRepoFullName ?? project?.gitRepoUrl);
        if (repo) {
          const remote = await deps.shell.exec('git remote get-url origin', { cwd, timeout: 3000 }).catch(() => undefined);
          if (remote?.exitCode === 0 && parseGitHubRepoFullName(remote.stdout)?.toLowerCase() === repo.toLowerCase()) {
            let compare = siteContains.get(cwd);
            if (!compare) {
              compare = createCommitContainment(deps.shell, cwd);
              siteContains.set(cwd, compare);
            }
            const included = await compare(commit, deployed, mergedAt);
            if (included !== undefined) return included;
          }
        }
        return remoteSiteContains(projectId, commit, deployed);
      },
    }),
    publicBaseUrl,
    acceptanceTasks: acceptanceTaskService,
    approvedPlanFor: (projectId, planId) => planning.approvedDesignRequirement(projectId, planId),
    frameworkProbe: createDesignFrameworkBrowser(process.env.CDS_DESIGN_BROWSER_EXECUTABLE),
    referenceCapture: isolatedDesignBrowser ? createDesignReferenceContainer(deps.shell, resolveDesignBrowserImage)
      : createDesignReferenceBrowser(process.env.CDS_DESIGN_BROWSER_EXECUTABLE),
    handoff: isolatedDesignBrowser ? { check: createDesignHandoffContainer(deps.shell, resolveDesignBrowserImage) } : {},
    ...(isolatedDesignBrowser ? { captureCover: createDesignCoverContainer(deps.shell, resolveDesignBrowserImage) } : {}),
    captureAcceptance: createDesignAcceptanceBrowser(installedWebDist,
      process.env.CDS_DESIGN_BROWSER_EXECUTABLE,
      createDesignPreviewBuild(async ({ projectId, commit, preview }) => {
        if (isPreviewInstance() || clusterIdentity.getConfig()?.role === 'member') return undefined;
        const current = await planning.pullRequestPreview(projectId, preview.pullRequest);
        if (current?.status !== 'ready' || current.commit !== commit || current.url !== preview.url || !current.branchId) return undefined;
        const branch = deps.stateService.getBranch(current.branchId);
        const host = publicPreviewHost(deps.config);
        if (!branch || branch.projectId !== projectId || branch.executorId || !host) return undefined;
        const primary = computePublishedBranchWebEntries(deps.stateService, branch, host)[0];
        if (!primary?.serviceId) return undefined;
        return servingRuntime(branch.services[primary.serviceId])?.containerId;
      }, deps.shell)) ?? (isolatedDesignBrowser ? createDesignAcceptanceContainer(deps.shell, resolveDesignBrowserImage, installedWebDist,
        createDesignCaptureCache(path.join(deps.config.repoRoot, '.cds', 'design-captures'))) : undefined),
    reviewer: projectReviewerLookup(async id => {
      if (systemAccount && authMode === 'basic' && systemAccount.id === id) {
        const owner = { id, label: systemAccount.name || systemAccount.username || '系统管理员' };
        return () => owner;
      }
      const user = await authService?.findUserById(id);
      return projectId => user && user.status === 'active' && (isSystemAdministrator(user) || activeProjectMember(user, projectId))
        ? { id, label: user.name || user.username || user.githubLogin || user.id }
        : undefined;
    }),
    feedbackAssignees: async projectId => {
      const state = deps.stateService;
      const collaboration = state.getProject(projectId)?.agentKeyCollaboration;
      const users = await authService?.listUsers() ?? [];
      const people = users.filter(user => user.status === 'active' && (isSystemAdministrator(user) || activeProjectMember(user, projectId)))
        .map(user => ({ id: user.id, label: user.name || user.username || user.githubLogin || user.id, kind: 'person' as const }));
      if (systemAccount && authMode === 'basic') {
        people.push({ id: systemAccount.id, label: systemAccount.name || systemAccount.username || '系统管理员', kind: 'person' });
      }
      const agents = state.getAgentKeys(projectId)
        .filter(key => (collaboration || key.designAccess === 'feedback' || key.designAccess === 'publish')
          && dtsCredentialAllowed(state, { kind: 'project-key', id: key.id }, projectId, 'design'))
        .map(key => {
          const author = designProjectKeyAuthor(key);
          const requestLabel = author.label.match(/^授权密钥\s*\(申请\s+[^·)]+(?:·\s*(.+))?\)$/);
          return requestLabel ? { ...author, label: key.requesterAgentName?.trim() || requestLabel[1]?.trim() || '旧授权' } : author;
        });
      return [...new Map([...agents, ...people].map(person => [person.id, person])).values()];
    },
    sourcePackage: (projectId, commit, sourcePath) => {
      const project = deps.stateService.getProject(projectId);
      const root = project && !project.mirror ? deps.stateService.getProjectSourceRoot(projectId, deps.config.repoRoot) : undefined;
      return root ? readDesignSourceZip(root, commit, sourcePath) : Promise.resolve(undefined);
    },
    resolvePreview: async (projectId, pullRequest, commit) => {
      const preview = await planning.pullRequestPreview(projectId, pullRequest);
      return preview?.status === 'ready' && preview.url && preview.commit && (!commit || preview.commit === commit)
        ? { commit: preview.commit, url: preview.url } : undefined;
    },
    resolveInstalled: async (projectId, commit) => {
      const project = deps.stateService.getProject(projectId);
      const projectRepo = parseGitHubRepoFullName(project?.githubRepoFullName ?? project?.gitRepoUrl);
      if (!projectRepo || project?.mirror || isPreviewInstance() || clusterIdentity.getConfig()?.role === 'member') return undefined;
      const repoRoot = deps.config.repoRoot;
      try {
        const restartStatus = resolveRestartStatus({
          activeSelfUpdate: deps.stateService.getActiveSelfUpdate(), restartWait: getRestartWait(),
          lastSelfUpdate: deps.stateService.getSelfUpdateHistory(1)[0],
          daemonReadyAt: deps.stateService.getState().daemonReadyAt ?? null,
          pidStartedAt: (globalThis as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT ?? null,
        });
        if (restartStatus === 'pending' || restartStatus === 'incomplete') return undefined;
        const dist = path.join(repoRoot, 'cds', 'web', 'dist');
        const sha = (await fs.promises.readFile(path.join(dist, '.build-sha'), 'utf8')).trim().toLowerCase();
        if (!/^[a-f0-9]{40}$/.test(sha) || (commit && commit !== sha) || fs.existsSync(path.join(dist, '.build-error'))) return undefined;
        const options = { cwd: repoRoot, timeout: 3000 };
        const [head, remote] = await Promise.all([
          deps.shell.exec('git rev-parse --verify HEAD', options), deps.shell.exec('git remote get-url origin', options),
        ]);
        if (head.exitCode !== 0 || head.stdout.trim().toLowerCase() !== sha || remote.exitCode !== 0
          || parseGitHubRepoFullName(remote.stdout)?.toLowerCase() !== projectRepo.toLowerCase()
          || deps.stateService.getActiveSelfUpdate()) return undefined;
        return { commit: sha, url: new URL(publicBaseUrl).origin };
      } catch {
        return undefined;
      }
    },
    findDebt: async (projectId, debtId, sourceRef) => await planning.designAcceptanceDebt(projectId, debtId, sourceRef) === debtId,
    resolveDebtProposal: (projectId, proposalId, sourceRef) => planning.designAcceptanceDebt(projectId, proposalId, sourceRef),
    createDebt: async ({ projectId, actor, sourceRef, title, actual, version, pullRequest, commit, expected, high }) => {
      const [designId, runId] = sourceRef.split('/');
      const url = new URL('/design', publicBaseUrl);
      url.search = new URLSearchParams({ project: projectId, design: designId, version: String(version), tab: 'accept', run: runId }).toString();
      const source = { type: 'test', ref: sourceRef, url: url.href };
      const draft = { title, summary: `稿件 V${version} · ${pullRequest === undefined ? '主用 CDS' : `PR #${pullRequest}`} · 提交 ${commit}\n${actual}`,
        priority: high ? 'high' : 'mid', criteria: [expected.slice(0, 400)] };
      const requestId = 'design-debt-' + crypto.createHash('sha256').update(sourceRef).digest('hex');
      const command = actor.kind === 'human' ? { type: 'debt.create', requestId, source, ...draft }
        : { type: 'proposal.submit', kind: 'debt', requestId, source, draft };
      const receipt = await planning.command(projectId, actor, command, { designSourceRef: sourceRef });
      const result = receipt.result as { id: string };
      return { id: result.id, pending: (await planning.designAcceptanceDebt(projectId, result.id, sourceRef)) !== result.id };
    },
  });
  const designShareHandoff = isPreviewInstance() ? undefined : designShareHandoffConfig(publicBaseUrl, process.env);
  app.use('/api', createDesignWorkspaceRouter({
    service: designWorkspace,
    boards: designBoards,
    serverEventLogStore: deps.serverEventLogStore,
    knownProjects: () => deps.stateService.getProjects().map(project => project.id),
    resolveProjectId: selector => deps.stateService.getProject(selector)?.id,
    mapShareHandoff: () => designShareHandoff,
    reviewCandidates: async projectId => {
      const users = await authService?.listUsers() ?? [];
      return buildDesignReviewCandidatesList(
        users,
        projectId,
        (user, pid) => activeProjectMember(user as CdsUser, pid),
        systemAccount && authMode === 'basic' ? systemAccount : null,
      );
    },
    resolveAccess: (req, projectId) => {
      if ((req as express.Request & { _aiSession?: ApprovedAiSession })._aiSession?.id === 'static') {
        if (req.get('x-cds-task-request')) return feedbackTaskActor(req, deps.stateService, projectId);
        if (req.get('x-cds-draft-request')) return draftTaskActor(req, deps.stateService, projectId);
        return rejectPlanning(403, 'design_project_credential_required',
          '已连接 CDS，当前身份没有项目设计权限。助手可以为单份草稿或指定版本的反馈申请授权。');
      }
      const actor = resolveEngineeringPlanningAccess(req, deps.stateService, projectId, 'design');
      const administrator = isHumanSystemOwner(req);
      if (actor) {
        const steward = actor.kind === 'human' && administrator;
        return { ...actor, steward, feedbackSupplement: steward };
      }
      // 画板随项目走、同仓联合项目共享且免申请 design-publish 权限：
      // 拥有本项目或任一同仓联合项目权限的人类成员与常规项目凭据，在 /boards* 与 /boards-mcp 上均自动获得画板访问与编辑权限（转为正式设计稿需求仍须目标项目 write 权限）。
      const normPath = normalizedDesignPath(req.originalUrl);
      const isBoardEndpoint = Boolean(
        normPath && (normPath === '/api/projects/:projectId/design/boards-mcp'
          || normPath.startsWith('/api/projects/:projectId/design/boards')),
      );
      const targetProject = deps.stateService.getProject(projectId);
      if (isBoardEndpoint && targetProject && targetProject.id === projectId && !targetProject.mirror) {
        const jointIds = resolveJointBoardProjectIds(deps.stateService, projectId);
        for (const candidateProjectId of jointIds) {
          if (candidateProjectId !== projectId) {
            const jointActor = resolveEngineeringPlanningAccess(req, deps.stateService, candidateProjectId, 'design');
            if (jointActor) {
              return {
                ...jointActor,
                permissions: ['read'],
                steward: jointActor.kind === 'human' && administrator,
                feedbackSupplement: jointActor.kind === 'human' && administrator,
              };
            }
          }
          const projKey = (req as express.Request & { cdsProjectKey?: { projectId: string; keyId: string } }).cdsProjectKey;
          const candidateProject = deps.stateService.getProject(candidateProjectId);
          if (projKey && projKey.projectId === candidateProjectId && candidateProject && !candidateProject.mirror) {
            const keyAllowed =
              dtsCredentialAllowed(deps.stateService, { kind: 'project-key', id: projKey.keyId }, candidateProjectId, 'project')
              || dtsCredentialAllowed(deps.stateService, { kind: 'project-key', id: projKey.keyId }, candidateProjectId, 'planning');
            if (keyAllowed) {
              const credential = deps.stateService.getAgentKeys(candidateProjectId).find(item => item.id === projKey.keyId);
              if (credential) {
                const author = designProjectKeyAuthor(credential);
                const ownerUserId = designProjectKeyOwnerUserId(credential);
                return {
                  kind: 'agent',
                  id: author.id,
                  label: author.label,
                  ...(ownerUserId ? { ownerUserId } : {}),
                  permissions: ['read'],
                };
              }
            }
          }
        }
      }
      return null;
    },
  }));
  // 免登录只读签名分享与飞书/外部文档嵌入入口 `/b/:token`（不携带管理台会话，允许跨源 iframe 嵌入）
  app.get('/b/:token', async (req, res) => {
    res.set({
      'Cache-Control': 'private, no-store, no-transform',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors *",
    });
    try {
      const resolved = await designBoards.resolvePublicShare(
        req.params.token,
        deps.stateService.getProjects().map(project => project.id),
      );
      const frame = typeof req.query.frame === 'string' && req.query.frame.trim() ? req.query.frame.trim() : undefined;
      res
        .status(200)
        .type('text/html; charset=utf-8')
        .send(
          toPortableDcHtml(resolved.board, {
            readOnlyShare: true,
            expiresAt: resolved.share.expiresAt,
            ...(frame ? { singleFrameSelector: frame } : {}),
          }),
        );
    } catch (error) {
      const status = error instanceof PlanningError ? error.status : 404;
      const msg = error instanceof PlanningError ? error.message : '未找到对应的公开自由画板分享链接';
      res
        .status(status)
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>分享链接不可用</title></head><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5f8;color:#0f172a;font-family:Inter,system-ui,sans-serif;"><div style="padding:24px 28px;border-radius:16px;background:#fff;border:1px solid rgba(15,23,42,0.12);max-width:440px;text-align:center;"><h1 style="font-size:16px;margin:0 0 8px;">画板分享链接不可用</h1><p style="font-size:13px;color:#475569;margin:0;">${msg.replace(/[<>&"]/g, '')}</p></div></body></html>`,
        );
    }
  });
  app.get('/api/auth/design/notices', async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    res.locals.cdsSkipHttpLog = true;
    if (isPreviewInstance() || !previewAccessPerson(req)) return res.status(403).json({ message: '请登录 CDS 查看自己的设计评审通知' });
    try {
      const projects = deps.stateService.getProjects();
      const scope = projects.flatMap(project => {
        const actor = resolveEngineeringPlanningAccess(req, deps.stateService, project.id);
        return actor ? [{ projectId: project.id, actor }] : [];
      });
      const notices = (await designWorkspace.reviewInbox(scope)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 50);
      res.json({ notices });
    } catch { res.status(503).json({ message: '暂时无法读取设计评审通知' }); }
  });
  const stopPlanningSweep = startPlanningSweep({
    deferFirstRun: deps.deferPlanningSweep,
    projects: () => clusterIdentity.getConfig()?.role === 'member' ? []
      : deps.stateService.getProjects().filter(project => !project.mirror).map(project => project.id),
    sweep: async (projectId, through, signal) => {
      await planning.sweepRecordedRemovals(projectId, through);
      if (signal.aborted) return;
      await planning.scanGithubFileAnchors(projectId);
      if (signal.aborted) return;
      await planning.sweepDuplicatePairs(projectId, through, signal);
    },
    onError: () => console.warn('[engineering-planning] 功能消失巡检暂不可用，将重试'),
  });
  let planningShutdown: Promise<void> | undefined;
  const closePlanning = () => planningShutdown ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Reserve time in the process shutdown window for the control plane's state flush.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('工程规划资源退出等待超时')), 2_000);
    });
    try {
      await Promise.race([deadline, stopPlanningSweep().then(async () => {
        await Promise.all([planningStore.close?.(), designStore.close?.(), designBoardStore.close?.(), previewAccessStore.close?.(), improvementStore.close?.()]);
      })]);
    } finally {
      clearTimeout(timer);
    }
  })();
  app.once('close', () => { void closePlanning().catch(() => console.warn('[engineering-planning] 资源收尾未确认')); });
  deps.registerResourceShutdown?.(closePlanning);

  const dtsActor = (req: express.Request): DtsActor => {
    const r = req as express.Request & { cdsProjectKey?: { projectId: string; keyId: string }; _aiSession?: { id: string; token: string };
      cdsPrincipal?: { credentialId: string }; _cdsBasicHumanAuth?: boolean; cdsUser?: { id?: string; username?: string } };
    if (r.cdsProjectKey) return { kind: 'project-key', id: r.cdsProjectKey.keyId };
    if (r.cdsPrincipal) return { kind: 'principal', id: r.cdsPrincipal.credentialId };
    if (r._aiSession?.id === 'static') return { kind: 'static', id: 'static', fingerprint: dtsHash(r._aiSession.token) };
    if (r._cdsBasicHumanAuth && r.cdsUser?.username) return { kind: 'legacy-owner', id: r.cdsUser.username };
    if (r.cdsUser?.id) return { kind: 'user', id: r.cdsUser.id };
    return dtsReject('dts_identity_required', '请先使用已授权的账号或项目凭据接入数据同步', 403);
  };
  const dtsStore = new DtsStore(process.env.CDS_MONGO_URI, process.env.CDS_MONGO_DB || 'cds_state_db');
  const dtsService = new DtsService(dtsStore, deps.stateService, deps.serverEventLogStore, async (actor, projectId) => {
    if (!deps.stateService.getProject(projectId) || authMode === 'disabled') return false;
    if (actor.kind === 'project-key' || actor.kind === 'principal') return dtsCredentialAllowed(deps.stateService, actor, projectId);
    if (actor.kind === 'static') return [process.env.CDS_AI_ACCESS_KEY || process.env.AI_ACCESS_KEY, deps.stateService.getCustomEnv()?.AI_ACCESS_KEY]
      .some(value => value && dtsHash(value) === actor.fingerprint);
    if (actor.kind === 'legacy-owner') return authEnabled && actor.id === cdsUser;
    const user = await authService?.findUserById(actor.id);
    return Boolean(user?.status === 'active' && isSystemAdministrator(user));
  }, undefined, { freeBytes: c => dtsManagedFreeBytes(deps.stateService, deps.shell, c) });
  app.locals.dtsService = dtsService;
  app.use('/api', createDtsRouter({ service: dtsService, state: deps.stateService, actor: dtsActor }));
  const dtsTimer = setInterval(() => {
    if (clusterIdentity.getConfig()?.role !== 'member') void dtsService.tick(deps.stateService.getProjects().map(p => p.id))
      .catch(() => console.warn('[dts] 后台同步状态核对失败，将保留任务保护并等待重试'));
  }, 5_000);
  dtsTimer.unref();
  const stopDts = async () => { clearInterval(dtsTimer); await dtsStore.close(); };
  app.once('close', () => { void stopDts(); });
  deps.registerResourceShutdown?.(stopDts);

  void reviews.start().catch((error: Error) => console.error('[code-review] recovery failed:', error.message));
  app.use('/api/acceptance', createAcceptanceTasksRouter({ service: acceptanceTaskService,
    designActor(req, projectId, writable) {
      const actor = resolveEngineeringPlanningAccess(req, deps.stateService, projectId, 'design');
      return actor && (!writable || !actor.gitPublishOnly && actor.permissions.includes('write')) ? { id: actor.id, label: actor.label } : undefined;
    },
    verifyDesignTask: (task, writable) => designWorkspace.verifyAcceptanceTask(task, writable),
  }));

  // 快捷提 bug（Ctrl+B）：转发凭据只在服务端读取，前端只调本端点。
  // 数据目录与验收报告同级（cache 的父目录），未配置转发时退化为本地留存。
  app.use('/api', createBugReportsRouter({
    getDataDir: () => path.dirname(deps.stateService.getCacheBase()),
    readStoredForwardConfig: () => deps.stateService.getBugReportForwardingConfig(),
    readEnvironmentForwardConfig: () => resolveForwardConfig(),
    writeStoredForwardConfig: (input) => {
      const saved = deps.stateService.setBugReportForwardingConfig(input);
      return { ...input, updatedAt: saved.updatedAt };
    },
    clearStoredForwardConfig: () => deps.stateService.clearBugReportForwardingConfig(),
    getSuggestedMapBaseUrl: () => deps.stateService.getActiveCdsConnections()
      .find((connection) => connection.partnerKind === 'map' && connection.partnerBaseUrl)
      ?.partnerBaseUrl || process.env.CDS_MAP_BASE?.trim() || '',
    authenticateMapConnectionToken: (rawToken) => {
      if (!rawToken) return null;
      const connection = deps.stateService.findActiveCdsConnectionByLongTokenHash(sha256Hex(rawToken));
      return connection?.clusterMemberId ? null : connection ?? null;
    },
    isSecretStorageEncrypted: () => isSealingEnabled(),
  }));

  // 服务端站内信账本读写。挂在全局认证网关之后，与 bug-reports 同款；账本本身与
  // 事件订阅在上面（搜 startNoticeLedger）。外发未配置时如实回 configured:false，
  // 前端面板顶部据此显示「仅记录在本地，未外发」——绝不暗示已经通知过谁。
  app.use('/api', createHostCapacityObservationRouter(hostCapacityObservation));
  app.use('/api', createHostCapacitySamplingRouter(hostCapacitySampling));
  app.use('/api', createNoticesRouter({
    ledger: noticeLedger,
    privateLedger: req => canInspectHealing(req) ? perception?.ledger : undefined,
    getOutboundStatus: () => {
      try { return getNoticeOutbound() ? { configured: true } : { configured: false, reason: '未连接 MAP，通知仅保存在 CDS' }; }
      catch { return { configured: false, reason: 'MAP 通知配置读取失败，请检查服务端接入配置' }; }
    },
  }));

  app.use('/api', createDeploymentRunsRouter({
    deploymentRunService,
    deploymentDiagnosisService,
    assertProjectAccess: assertProjectAccess as any,
  }));

  const dispatchVersion = async (
    version: import('./types.js').DeploymentVersion,
    trigger: 'manual' | 'rollback',
    caller: express.Request,
  ): Promise<import('./routes/deployment-versions.js').VersionDispatchResult> => {
    const config = clusterIdentity.getConfig();
    const link = config?.role === 'member' ? memberVersions.begin(caller, config, version) : undefined;
    if ((config?.role === 'member' || trustedClusterIdentity(caller)) && !link) {
      return { accepted: false, status: 403 };
    }
    try {
      const upstream = await fetch(
        `http://127.0.0.1:${deps.config.masterPort}/api/branches/${encodeURIComponent(version.branchId)}/deploy`,
        {
          method: 'POST', redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            ...(link ? { [versionDispatchHeader]: link.id } : { 'X-CDS-Internal': '1' }),
            'X-CDS-Trigger': trigger === 'rollback' ? 'system' : 'manual',
            'X-CDS-Source-Project-Id': version.projectId,
            'X-CDS-Source-Branch-Id': version.branchId,
          },
          body: JSON.stringify({ versionId: version.id }),
        },
      );
      const runId = upstream.headers.get('x-cds-deployment-run-id') || undefined;
      if (upstream.ok) {
        void upstream.text().catch(() => { /* 后台部署继续，调用方按 runId 跟踪 */ });
        return { accepted: true, status: upstream.status, runId };
      }
      const error = (await upstream.text().catch(() => '')).slice(0, 500);
      return { accepted: false, status: upstream.status, error };
    } catch (err) {
      return { accepted: false, status: 503, error: (err as Error).message };
    } finally {
      link?.release();
    }
  };

  app.use('/api', createDeploymentVersionsRouter({
    deploymentVersionService,
    assertProjectAccess: assertProjectAccess as any,
    dispatchVersion,
  }));

  // 复制集模式（design.cds.replica-set）：单服务多版本并排 + forwarder 分流。
  const replicaSetService = new ReplicaSetService({
    state: deps.stateService,
    container: deps.containerService,
    versions: deploymentVersionService,
    shell: deps.shell,
    portStart: deps.config.portStart,
    // 多 master 共宿主的实例身份（Codex 第十九轮 P1）：专用隔离实例容器名/label
    instanceId: computeCdsInstanceId(deps.config.repoRoot),
    // 与部署路径同口径（branches.ts remoteAttributed，Codex 第二十五轮 P1）：
    // executorId 非空且不以 'master-' 开头即远端归属——注册表查不到（已注销/
    // 离线/registry 不可用）时**保守视为远端**，绝不在 master 本机替离线执行器
    // 物化副本（错 docker 网络错端口的分裂宿主副本）。
    isRemoteBranch: (branch) => {
      if (!isRemoteExecutorOwned(branch.executorId)) return false;
      const node = deps.registry?.getAll().find((n) => n.id === branch.executorId);
      return !node || node.role !== 'embedded';
    },
    logger: console,
  });
  // 启动收敛：CDS 自更新/重启会打断执行中的复制集计划——开机把僵尸 running
  // 计划标记为中断，杜绝「更新 CDS 导致的不一致」（用户点名的安全防线）
  replicaSetService.reconcileInterruptedPlans();
  // 副本容器真身对账（2026-07-26 孤儿收割器误杀事故）：启动即对账一次收敛
  // CDS 停机期间的副本死亡，此后每分钟兜底；取证器 die 事件另走秒级摘流。
  // executor 节点不跑：集群共享 state 时它拿本机 docker 对账会误杀 master 的成员
  // （成员容器只在 master 本机，与 auto-lifecycle 的协调者集中纪律同源）。
  if (deps.config.mode !== 'executor') {
    replicaSetService.startMemberReconcileLoop();
    setReplicaMemberDeathListener((containerName, verdict) =>
      replicaSetService.noteMemberContainerDeath(containerName, verdict));
  }
  app.use('/api', createReplicaSetsRouter({
    stateService: deps.stateService,
    replicaSetService,
    deploymentVersionService,
    assertProjectAccess: assertProjectAccess as any,
    dispatchVersion,
    getDeploymentRunStatus: (runId) => deploymentRunService.get(runId)?.status,
    rootDomains: deps.config.rootDomains || [],
  }));

  app.use('/api', createTopologyRouter({
    stateService: deps.stateService,
    assertProjectAccess: assertProjectAccess as any,
    getPublishedRoutes: deps.getPublishedRoutes,
    envConfig: { jwtIssuer: deps.config.jwt.issuer, previewHost: deps.config.previewDomain || deps.config.rootDomains?.[0] },
    // 与复制集 isRemoteBranch 同口径：注册表查不到时保守视为远端
    isRemoteExecutorBranch: (branch) => {
      if (!isRemoteExecutorOwned(branch.executorId)) return false;
      const node = deps.registry?.getAll().find((n) => n.id === branch.executorId);
      return !node || node.role !== 'embedded';
    },
  }));

  app.use('/api', createManagedProjectsRouter({
    stateService: deps.stateService,
    managedProjectService,
    assertProjectAccess: assertProjectAccess as any,
  }));

  if (deps.branchLifecycleService) app.use('/api', createBranchLifecycleRouter(deps.stateService, deps.branchLifecycleService));
  const cdsEventOptions: CdsEventOptions = {
    stateService: deps.stateService,
    authDisabled: authMode === 'disabled' && !publicTicketSsoConfig(resolveSsoConfig()).enabled,
    canNotifySession: async req => {
      if (authMode === 'disabled' && !publicTicketSsoConfig(resolveSsoConfig()).enabled) return true;
      const connectedAccountId = verifiedHumanAccountId(req);
      if (!connectedAccountId) return false;
      const local = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
      const current = local ? await authService?.validateSession(local, { renew: false }) : null;
      const initial = (req as express.Request & { cdsUser?: CdsUser }).cdsUser;
      if (current?.user.id === connectedAccountId &&
          current.user.isSystemOwner === initial?.isSystemOwner &&
          Boolean(current.user.isAdministrator) === Boolean(initial?.isAdministrator)) return true;
      if (systemAccount?.id === connectedAccountId && verifyHumanSessionToken(
        readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies)),
        cdsUser!, browserPassword(), sessionTtlMs,
      )) return true;
      const sso = connectedAccountId.startsWith('sso:') ? ticketSsoSession(req, ticketSsoSessionStore, hostSessionCookies) : null;
      return Boolean(sso && `sso:${sso.identity.subject}` === connectedAccountId);
    },
  };
  app.use('/api', createBranchRouter({
    subscribeBranchActivity,
    subscribeOwnerCdsEvents: (req, res) => subscribeOwnerCdsEvents(req, res, cdsEventOptions),
    selfMaintenanceRuntime: selfMaintenance,
    revalidateSelfUpdate: async req => {
      if (authMode === 'disabled' && !publicTicketSsoConfig(resolveSsoConfig()).enabled) return true;
      const original = req as typeof req & {
        cdsUser?: CdsUser;
        cdsSession?: unknown;
        _cdsBasicHumanAuth?: boolean;
        cdsLegacyMachineAuth?: boolean;
        _aiSession?: ApprovedAiSession;
      };
      if (original.cdsSession && authService) {
        const token = readBrowserCookie(req.headers.cookie, sessionCookieName(GH_SESSION_COOKIE, hostSessionCookies));
        const session = await authService.validateSession(token ?? null, { renew: false });
        return Boolean(session && session.user.id === original.cdsUser?.id
          && isSystemAdministrator(session.user) === isSystemAdministrator(original.cdsUser));
      }
      if (original._cdsBasicHumanAuth) {
        const token = readBrowserCookie(req.headers.cookie, sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies));
        return Boolean(authEnabled && verifyHumanSessionToken(token, cdsUser!, cdsPass!, sessionTtlMs));
      }
      if (original.cdsLegacyMachineAuth) {
        return tokenMatches(typeof req.headers['x-cds-token'] === 'string' ? req.headers['x-cds-token'] : '', validToken);
      }
      const session = resolveAiSession(req, deps.stateService);
      return Boolean(original._aiSession && session?.id === original._aiSession.id
        && (!session.expiresAt || Date.parse(session.expiresAt) > Date.now()));
    },
    stateService: deps.stateService,
    worktreeService: deps.worktreeService,
    containerService: deps.containerService,
    shell: deps.shell,
    config: deps.config,
    schedulerService: deps.schedulerService,
    janitorService: deps.janitorService,
    registry: deps.registry,
    getClusterStrategy: deps.getClusterStrategy,
    githubApp: githubAppClient,
    serverEventLogStore: deps.serverEventLogStore,
    branchOperationCoordinator: deps.branchOperationCoordinator,
    deploymentRunService,
    deploymentVersionService,
    managedProjectService,
  }));

  // 2026-05-28: 单一 SSE 通道 + 任务化刷新。
  // 必须挂在 createBranchRouter 之后,因为 cache.init() 在 branches.ts 里执行,
  // cds-events 路由要读已 init 好的 cache。
  app.use('/api', createCdsEventsRouter(cdsEventOptions));

  // 2026-05-28: 运维控制台 — 取代"需要 SSH 上服务器"的运维操作。
  // 提供 nginx reload / 配置 dump / shell 等高级操作的 UI 一键执行入口。
  // 所有 op 走 access key 鉴权 + 服务端注册表(不接受任意命令),destructive 需 confirm。
  app.use('/api', createOperatorConsoleRouter({
    stateService: deps.stateService,
    shell: deps.shell,
    repoRoot: deps.config.repoRoot,
    hostSessionCookies,
    serverEventLogStore: deps.serverEventLogStore,
  }));

  // ── GitHub App webhook + linking endpoints (P6) ──
  //
  // POST /api/github/webhook is public-facing (GitHub hits it) but
  // protected by HMAC signature verification inside the route handler.
  // The GET /api/github/app + /installations + /projects/:id/github/link
  // endpoints go through the normal auth middleware (cookie or AI key).
  // When githubApp isn't configured, /github/webhook returns 503 and the
  // other endpoints return 503 — the frontend hides the integration UI.
  app.use('/api', createGithubWebhookRouter({
    stateService: deps.stateService,
    branchOperationCoordinator: deps.branchOperationCoordinator,
    worktreeService: deps.worktreeService,
    shell: deps.shell,
    config: deps.config,
    githubApp: githubAppClient,
    serverEventLogStore: deps.serverEventLogStore,
    observePlanningGithubEvent: createPlanningGithubObserver(deps.stateService, planning),
    // 自动发布规则：push 命中分支时由发布侧判据决定叫醒哪些规则。
    runPushRules: (ctx) => scheduledJobService.runPushRules(ctx),
  }));

  // P4 Part 18 (D.3): storage-mode management endpoints. Requires the
  // shared storageModeContext which index.ts populates during
  // initStateService(). Absent in pre-D.3 tests that spin up the
  // server without a real storage context — the router is optional.
  if (deps.storageModeContext && deps.stateFile) {
    app.use('/api', createStorageModeRouter({
      stateService: deps.stateService,
      stateFile: deps.stateFile,
      repoRoot: deps.config.repoRoot,
      context: deps.storageModeContext,
    }));
  }

  // Customisable PR preview comment template (GET/PUT/preview). The
  // Settings panel "评论模板" tab talks to this router; the webhook
  // path (postOrUpdatePrComment) reads state back via StateService,
  // not through HTTP — the router is purely for admin editing.
  app.use('/api', createCommentTemplateRouter({
    stateService: deps.stateService,
    config: deps.config,
  }));

  // P4 Part 18 (Phase E): GitHub OAuth Device Flow router.
  //
  // The router is always mounted so the frontend can hit /status +
  // get { configured: false } when CDS_GITHUB_CLIENT_ID is unset
  // and gracefully hide the Sign-in button. When configured, the
  // full Device Flow + repo listing is available.
  //
  // We instantiate a SEPARATE GitHubOAuthClient here (vs the one
  // used for CDS session auth) because Device Flow only needs the
  // client_id — no secret. This lets setups that don't use GitHub
  // for CDS login still offer the repo picker.
  {
    // P4 Part 18 (Phase E): instantiate a Device-Flow-only GitHub
    // OAuth client. Reuses the same GitHubOAuthClient class already
    // imported at the top of this file — device flow methods only
    // need client_id, so an empty client_secret is fine here.
    const ghClientId = process.env.CDS_GITHUB_CLIENT_ID;
    const deviceClient = ghClientId
      ? new GitHubOAuthClient({
          clientId: ghClientId,
          clientSecret: process.env.CDS_GITHUB_CLIENT_SECRET || '',
        })
      : null;
    app.use('/api', createGithubOAuthRouter({
      stateService: deps.stateService,
      githubClient: deviceClient,
    }));
  }

  // NOTE: The SPA fallback (`app.get('*', ...)`) is intentionally NOT
  // registered here. Routes mounted later in `index.ts` (scheduler, cluster,
  // etc.) would otherwise be shadowed by the catch-all, because Express
  // traverses middleware in registration order. Call `installSpaFallback()`
  // once all dynamic routes have been mounted.

  // Log AI access key status
  if (process.env.CDS_AI_ACCESS_KEY) {
    console.log('  AI Access: static key configured (CDS_AI_ACCESS_KEY)');
  } else if (process.env.AI_ACCESS_KEY) {
    console.log('  AI Access: static key configured (legacy AI_ACCESS_KEY — 建议改名为 CDS_AI_ACCESS_KEY)');
  }
  console.log('  AI Pairing: enabled (POST /api/ai/request-access)');

  return app;
}

/**
 * Install the dashboard static-file serving and the SPA catch-all fallback.
 *
 * Must be called AFTER all `/api/*` routes have been mounted on the app
 * (including scheduler and cluster routers added from `index.ts`), because
 * `app.get('*', ...)` is a greedy handler that will intercept any unmatched
 * GET request in registration order. Installing it too early was the cause
 * of `/api/cluster/status` returning HTML instead of JSON in production —
 * the catch-all fired before the cluster router got a chance to match.
 *
 * See commit that moved this out of `createServer()` for the regression
 * details.
 */
/**
 * 审计所有已挂载的 /api/* 路由是否都有中文 label。
 *
 * 背景：Activity Monitor 左侧要展示"中文动作名 + URL"帮助用户看懂 AI 在干啥，
 * 而 label 由 `resolveApiLabel()` 的 staticMap + patterns 数组集中维护。
 * 新增路由如果漏改这里，用户端就只能看到裸 URL（如 `api/me`），
 * 规则 #cds-api-label-coverage 明确要求每条 /api/* 必须有 label。
 *
 * 做法：启动后扫一遍 `app._router.stack`，把 express 注册的每条 layer 展开成
 * `METHOD /path`，塞进 `resolveApiLabel()`，返回空串就打警告。开发环境立刻可见，
 * 生产环境通过日志暴露。
 *
 * 不做的事：
 *  - 不阻断启动（避免小问题把整个服务弄挂）
 *  - 不覆盖 :param 的具体值（因为 staticMap 和 patterns 就是按参数模式匹配的）
 *  - 忽略 /api 以外的路由（SPA、静态资源）
 */
export function auditApiLabels(app: express.Express): string[] {
  const missing: string[] = [];
  // express 的路由表结构：app._router.stack -> [layer, layer ...]
  // 一条 route layer 长这样：{ route: { path, methods: {get:true,...} } }
  // 一条子 router layer：{ name: 'router', handle: { stack: [...] }, regexp }
  //   regexp 来自 app.use('/api', router) 的前缀，需要把 /api/... 还原
  type Layer = {
    route?: { path: string | string[]; methods: Record<string, boolean> };
    name?: string;
    handle?: { stack?: Layer[] };
    regexp?: RegExp;
  };
  const router = (app as unknown as { _router?: { stack: Layer[] } })._router;
  if (!router?.stack) return missing;

  const extractPrefix = (re: RegExp): string => {
    // express mount prefix 的 regexp 例如 /^\/api\/?(?=\/|$)/i — 抠出字符串段
    const src = re.source
      .replace(/^\^/, '')
      .replace(/\\\//g, '/')
      .replace(/\?\(\?=.*$/, '')
      .replace(/\$$/, '')
      .replace(/\/\?$/, '');
    return src.startsWith('/') ? src : '';
  };

  const walk = (layers: Layer[], prefix: string) => {
    for (const layer of layers) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          // 只关心 /api/* 下的业务路由，不审计 SPA、/healthz 等
          const full = (prefix + p).replace(/\/+/g, '/');
          if (!full.startsWith('/api/') && full !== '/api') continue;
          for (const m of Object.keys(layer.route.methods)) {
            const method = m.toUpperCase();
            const label = resolveApiLabel(method, full);
            if (!label) missing.push(`${method} ${full}`);
          }
        }
      } else if (layer.name === 'router' && layer.handle?.stack && layer.regexp) {
        const sub = extractPrefix(layer.regexp);
        walk(layer.handle.stack, prefix + sub);
      }
    }
  };

  walk(router.stack, '');

  if (missing.length > 0) {
    console.warn(
      `[api-label] ${missing.length} 个 /api/* 路由没有中文 label（在 resolveApiLabel 的 staticMap/patterns 补上即可）:`,
    );
    for (const m of missing) console.warn(`  · ${m}`);
    console.warn(
      '[api-label] 详见 cds/CLAUDE.md「API label 全量覆盖」规则。',
    );
  }
  return missing;
}

export function installSpaFallback(
  app: express.Express,
  _legacyDirOverride?: string,
  reactDistOverride?: string,
  _migratedRoutes?: readonly string[],
): void {
  const reactDist = reactDistOverride || path.resolve(__dirname, '..', 'web', 'dist');

  // 在 SPA 兜底挂载前做一次 label 覆盖审计。SPA 的 `app.get('*')` 会吃掉
  // 后续所有路由，所以必须在这里做扫描。缺 label 的路由打 warning，但不阻断启动。
  auditApiLabels(app);

  // ── React app (cds/web/dist/) ──
  // React Router is the dashboard authority. Every non-API HTML route is
  // served from the Vite bundle; old .html filenames are kept only as
  // explicit redirects below. There is no legacy static-page fallback.
  const reactIndex = path.join(reactDist, 'index.html');
  const previousReactIndex = path.join(`${reactDist}.previous`, 'index.html');
  if (fs.existsSync(reactIndex)) {
    // ── Static assets (content-hashed, immutable) ──
    // Vite emits content-hashed filenames under /assets, so every file is
    // immutable and safe to cache for a year. We also compress text assets
    // (JS/CSS/SVG/JSON) on the fly with the built-in zlib — no extra npm
    // dependency (which would break the host's `pnpm install --frozen-lockfile`)
    // — and memoize the compressed buffer: these files never change, so each is
    // compressed exactly once. This cuts the dashboard bundle transfer from
    // ~199KB to ~60KB. SSE / streaming routes are never served from here, so
    // there is no streaming-compat risk. Fonts/images fall through to sendFile
    // verbatim (already compressed). Cache-Control here is `immutable` without
    // `no-cache`; note the host nginx still appends `no-cache` via add_header
    // until exec_cds.sh's template fix is reloaded (see render_nginx()).
    const assetsDir = path.join(reactDist, 'assets');
    // self-update 原子换代时会把原 dist 保留为 dist.previous。已打开的页面
    // 可能在换代后才触发旧懒加载 chunk；当前产物不存在该哈希文件时，
    // 只回退查找上一代 assets。两个目录都是固定受控根，仍执行同样的路径穿越检查。
    const previousAssetsDir = path.join(`${reactDist}.previous`, 'assets');
    const assetSearchDirs = [assetsDir, previousAssetsDir];
    const ASSET_COMPRESS_CACHE = new Map<string, Buffer>();
    // Bound the in-memory compressed-asset cache. Each zero-downtime web rebuild
    // emits new content-hashed filenames while the daemon does NOT restart, so
    // without eviction old entries would accumulate forever across deploys.
    // Cap by entry count AND total bytes; evict oldest (Map keeps insertion order).
    const ASSET_COMPRESS_CACHE_MAX_ENTRIES = 256;
    const ASSET_COMPRESS_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MB
    let assetCompressCacheBytes = 0;
    const rememberCompressed = (key: string, buf: Buffer): void => {
      ASSET_COMPRESS_CACHE.set(key, buf);
      assetCompressCacheBytes += buf.length;
      while (
        ASSET_COMPRESS_CACHE.size > ASSET_COMPRESS_CACHE_MAX_ENTRIES ||
        assetCompressCacheBytes > ASSET_COMPRESS_CACHE_MAX_BYTES
      ) {
        const oldest = ASSET_COMPRESS_CACHE.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        const evicted = ASSET_COMPRESS_CACHE.get(oldest);
        ASSET_COMPRESS_CACHE.delete(oldest);
        if (evicted) assetCompressCacheBytes -= evicted.length;
      }
    };
    const ASSET_TEXT_MIME: Record<string, string> = {
      '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json; charset=utf-8',
      '.map': 'application/json; charset=utf-8',
    };
    app.get('/assets/*', (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      let rel: string;
      try {
        rel = decodeURIComponent(req.path.slice('/assets/'.length));
      } catch {
        return res.sendStatus(400);
      }
      let filePath = '';
      for (const assetRoot of assetSearchDirs) {
        const candidate = path.join(assetRoot, rel);
        // Path-traversal guard: resolved path must stay inside the selected assets root.
        if (!candidate.startsWith(assetRoot + path.sep)) return res.sendStatus(404);
        try {
          if (fs.statSync(candidate).isFile()) {
            filePath = candidate;
            break;
          }
        } catch {
          /* try previous generation */
        }
      }
      if (!filePath) return res.sendStatus(404);

      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Vary', 'Accept-Encoding');

      const ext = path.extname(filePath).toLowerCase();
      const mime = ASSET_TEXT_MIME[ext];
      // Non-text (fonts/images): already compressed, serve verbatim.
      if (!mime) {
        return res.sendFile(filePath, { maxAge: '1y', immutable: true });
      }

      // 解析 Accept-Encoding 的 q 值,尊重显式禁用(如 `br;q=0` / `gzip;q=0`),
      // 不能只看 token 是否出现就发对应压缩(Codex #741 P2)。`*` 作为兜底权重。
      const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
      const encQ = new Map<string, number>();
      for (const part of accept.split(',')) {
        const seg = part.trim();
        if (!seg) continue;
        const [tokRaw, ...params] = seg.split(';');
        const tok = tokRaw.trim();
        if (!tok) continue;
        let q = 1;
        for (const p of params) {
          const m = p.trim().match(/^q=([0-9.]+)$/);
          if (m) q = Number.parseFloat(m[1]);
        }
        encQ.set(tok, Number.isFinite(q) ? q : 0);
      }
      const starQ = encQ.has('*') ? encQ.get('*')! : undefined;
      const qOf = (t: string): number => (encQ.has(t) ? encQ.get(t)! : (starQ ?? 0));
      const encoding = qOf('br') > 0 ? 'br' : qOf('gzip') > 0 ? 'gzip' : 'identity';
      res.setHeader('Content-Type', mime);

      if (encoding === 'identity') {
        return res.sendFile(filePath, { maxAge: '1y', immutable: true });
      }

      const cacheKey = `${filePath}:${encoding}`;
      let body = ASSET_COMPRESS_CACHE.get(cacheKey);
      if (!body) {
        try {
          const raw = fs.readFileSync(filePath);
          body =
            encoding === 'br'
              ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
              : zlib.gzipSync(raw, { level: 6 });
          rememberCompressed(cacheKey, body);
        } catch {
          return res.sendFile(filePath, { maxAge: '1y', immutable: true });
        }
      }
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Length', String(body.length));
      if (req.method === 'HEAD') return res.end();
      res.end(body);
    });
    // favicon and any other root-level files that Vite emits next to index.html
    const reactStatic = express.static(reactDist, {
      index: false,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
          res.setHeader('X-Frame-Options', 'DENY');
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    });
    // /index.html 不许走裸文件（Codex P2）：express.static 的 index:false 只关目录
    // 索引，显式请求 /index.html 仍会吐原始文件，绕过 sendReactIndex 的预览实例
    // 标记注入。跳过它让请求落到下方 catch-all 的 301 → /branch-list（注入版）。
    app.use((req, res, next) => {
      // Known virtual routes have no static file in normal builds. Avoid an
      // asynchronous negative lookup competing with the monitoring pool. Keep
      // exact static files and directories ahead of the React fallback.
      const virtual = /^(?:\/(?:project-list|branch-list|cds-settings|task-schedule|login|reports)|\/branches\/[a-zA-Z0-9_-]{1,128})$/.test(req.path);
      if (req.path === '/index.html' || (virtual && !fs.existsSync(path.join(reactDist, req.path)))) {
        next();
        return;
      }
      reactStatic(req, res, next);
    });
    // 预览实例标记注入（Codex P1，2026-07-15）：子 CDS 的 dashboard 通过分支预览
    // 域名访问时，web 端 apiUrl() 的 `/_cds` 直通会把 /api/* 送回**父** CDS（forwarder
    // 对任意 host 都把 /_cds 路由到 master）——子实例的 API 被整体绕过。服务端在
    // 自己是预览实例时往 index.html 注入 window.__CDS_PREVIEW_INSTANCE__=true，
    // web 端据此关闭 /_cds 直通（见 cds/web/src/lib/api.ts shouldPreferCdsPassthrough）。
    // 有持久化能力时把实际产物的标记随 HTML 返回，旧标签重传时仍携带原版本。
    // A normal independent CDS hosted behind another CDS also owns its API.
    // Routing is explicit and separate from preview security/storage behavior.
    const dashboardSameOriginApi = process.env.CDS_DASHBOARD_API_MODE === 'same-origin';
    const inject = () => isPreviewInstance() || dashboardSameOriginApi || Boolean(app.locals.browserEvidence);
    const entry = createDashboardEntry(reactIndex, previousReactIndex, inject() ? Boolean(app.locals.browserEvidence) : undefined);
    const sendReactIndex = async (res: express.Response): Promise<void> => {
      // 管理操作不能被不可信预览页以透明 iframe 诱导点击；报告 raw 嵌入走独立 API。
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      if (!inject()) {
        const file = fs.existsSync(reactIndex) ? reactIndex : fs.existsSync(previousReactIndex) ? previousReactIndex : null;
        if (file) { res.sendFile(file); return; }
      } else {
        const source = await entry(Boolean(app.locals.browserEvidence));
        if (source) {
          const script = [
            source.build ? `window.__CDS_EVIDENCE_BUILD__="${source.build}"` : '',
            isPreviewInstance() ? 'window.__CDS_PREVIEW_INSTANCE__=true' : '',
            dashboardSameOriginApi ? 'window.__CDS_SAME_ORIGIN_API__=true' : '',
          ].filter(Boolean).join(';');
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.send(source.html.replace('<head>', '<head><script>' + script + '</script>'));
          return;
        }
      }
      res.status(503).type('text/plain').send('CDS web release is switching; retry shortly.');
    };
    app.get('*', (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api/')) return next();
      const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      if (req.path === '/projects.html') return res.redirect(301, '/project-list' + qs);
      if (req.path === '/index.html') return res.redirect(301, '/branch-list' + qs);
      if (req.path === '/cds-settings.html') return res.redirect(301, '/cds-settings' + qs);
      if (req.path === '/login.html') return res.redirect(301, '/login' + qs);
      if (req.path === '/login-gh.html') return res.redirect(302, '/login' + qs);
      if (req.path === '/settings.html') {
        const project = typeof req.query.project === 'string' ? req.query.project.trim() : '';
        return project
          ? res.redirect(301, `/settings/${encodeURIComponent(project)}`)
          : res.redirect(302, '/project-list');
      }
      if (req.path === '/settings') return res.redirect(302, '/project-list');
      void sendReactIndex(res).catch(next);
    });
  } else {
    console.warn(
      '[cds-web] cds/web/dist/index.html not found; dashboard routes will not be served. Run `cd cds/web && pnpm build` before starting CDS.'
    );
  }
  // Final defense-in-depth:any unhandled /api/* path lands here as a
  // proper JSON 404. Keeps the contract "API endpoints always return JSON
  // (never HTML)" — which the frontend's apiRequest depends on for sane
  // error handling. Without this, missing routes 500 with HTML bodies.
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'not_found',
      method: req.method,
      path: req.path,
      message: `Unknown API endpoint: ${req.method} /api${req.path}`,
    });
  });
}

/**
 * basic 模式的会话 cookie（`cds_token`）。走统一的登录有效期策略，并在每次带 cookie 的
 * 已鉴权请求上重发，实现「只要在用就不会掉登录」——该模式没有服务端会话记录，只能这样滑动。
 */
function basicSessionCookie(token: string, ttlMs: number, secure: boolean, hostSessionCookies: boolean): string {
  const maxAgeSec = Math.max(0, Math.floor(ttlMs / 1000));
  return `${sessionCookieName(LEGACY_SESSION_COOKIE, hostSessionCookies)}=${token}; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`;
}
