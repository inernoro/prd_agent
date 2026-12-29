import { ownershipFormat, parseOwnershipHints } from './host-memory-inventory.js';
import { retiredExtraIds } from './branch-retirement.js';
import { GithubExpressError, validExpressRuntime } from './github-express-policy.js';
import { pullRegistryCandidate, registryStore } from './registry-access.js';
import {withWritableSourceLayer, sourceWorkspaceCommand} from './source-workspace.js';
import { nativeBindMountInspector, guardBindMountShell, type BindMountInspector } from './deployment-bind-mount-proof.js';
import { acquireBuildSlot } from './build-gate.js';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serviceRuntimeRefs, runtimeRef } from './service-runtime.js';
import { StaticWebService } from './static-web.js';
import { deploymentPhaseBudget, type DeploymentPhaseOwner, type SourceStartAdmission } from './deployment-phase-budget.js';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ContainerLogStreamHub, ContainerLogStreamEnd } from './container-log-stream-hub.js';
import { ObservationExecutionError } from './isolated-shell-executor.js';
import type { ObservationStreamExecutor } from './observation-stream-executor.js';
import { shellQuoteArg } from './secure-database-cli.js';
import { worktreePathActivity } from './worktree-path-activity.js';
import { assertProfileStorageBoundary, assertInfraStorageBoundary } from './deployment-storage-boundary.js';
import { profileStoragePlan, infraStoragePlan, inspectStoragePlan, resolveStorageImage, renderStoragePlan, withReadOnlyTools, withRuntimeTmpfs, withPreviewCompatibilityAssets, type DeploymentStoragePlan, type StorageBirthRequirements, UnsafeDeploymentStorageError } from './deployment-storage-plan.js';
import { preparePreviewCompatibilityAssets } from './preview-compatibility-assets.js';
import type { IShellExecutor, CdsConfig, BuildProfile, BranchEntry, ServiceState, InfraService, DeployModeOverride, BuildProfileOverride, ReadinessProbe, ExecResult } from '../types.js';
import { combinedOutput } from '../types.js';
import { dockerRuntimeResourceFlags } from './runtime-resource-limits.js';
import { resolveCommandTemplate, resolveEnvTemplates } from './compose-parser.js';
import {
  collectReuseCandidates,
  latestCommitImage,
  targetShaOf,
  normalizeBuildScope,
  proveFallbackImage,
  normalizeFallbackImages,
  type ReuseCandidate,
} from './prebuilt-reuse.js';
import { sanitizeDockerRestartPolicy } from '../config/docker-restart-policy.js';
import { resolveProfileRuntimeEnvWithProvenance, type PublishedEntrypointsEnv } from './env-provenance.js';
import { deployModeImage } from './deploy-mode-image.js';
import { slugifyBranchForImage } from './image-template-vars.js';
import { branchAppNetworkName, branchNetworkIsolationEnabled, resolveAppNetworkPlan } from './branch-network.js';
import { buildInfraPublishFlags, infraPublishBindHint, resolveInfraPublishHosts } from './infra-publish.js';
import { evaluateInfraAuthentication } from './infra-auth-policy.js';
import { applyMysqlConnectionDefaults, isMysqlFamilyImage, parseDeclaredMaxConnections, resolveConfiguredMysqlMaxConnections } from './infra-connection-defaults.js';
import { execDeploymentCheck, isObservationUnknown } from './observation-recheck.js';
import { admittedArtifactProfile, inspectDeploymentArtifacts, type ArtifactInspectionOptions } from './artifact-admission.js';
import { configuredImageCacheGovernance } from './image-cache-governance.js';
import { computeDeploymentConfigHash } from './deployment-version.js';

import { DOCKER_LOG_LIMIT_FLAGS, hasBoundedDockerLogs } from './docker-log-policy.js';
import { detectInfraKind } from './infra-exposure-audit.js';
export { DOCKER_LOG_LIMIT_FLAGS } from './docker-log-policy.js';
import { nodeModulesVolumeName } from '../util/node-modules-volume.js';
import { ensureDockerNetworkWithReclaim } from './docker-network-reclaim.js';
import { isPreviewInstance, previewInstanceBlockedMessage } from './preview-instance.js';
import { workloadCgroupFlags } from './workload-cgroup.js';
import { computeCdsInstanceId } from './orphan-container-reaper.js';
import {
  collectContainerDiagnostics,
  recordContainerLifecycleIntent,
  type ContainerLifecycleIntentKind,
} from './container-diagnostics.js';
import type { ServerEventLogSink, ServerEventRecord, ServerEventSeverity } from './server-event-log-store.js';

/**
 * 项目级 docker network 解析器接口。
 * ContainerService 通过这个接口查询 project.dockerNetwork（避免直接耦合 StateService）。
 *
 * Week 4.9 多项目网络隔离：每个项目都有独立 docker network `cds-proj-<id>`,
 * 跨项目容器互相不可见。老项目（pre-P4 / dockerNetwork 字段缺失）回退到
 * config.dockerNetwork 共享网络,保持 backward compat。
 */
export interface ProjectNetworkResolver {
  getServiceRuntime?(branchId: string, profileId: string): import('../types.js').ServiceRuntimeRef | undefined;
  /** 当前受管容器身份；保留的历史运行不能覆盖它的巡检结果。 */
  getAppContainerName?(branchId: string, profileId: string): string | undefined;
  /** 返回该项目的 dockerNetwork,缺失则返回 undefined（调用方走 config 兜底）。 */
  getDockerNetwork(projectId: string): string | undefined;
  /**
   * 返回该项目的 slug(可读名,如 `mdimp` / `prd-agent`),缺失/未实现则返回
   * undefined。Bug D-residual 用于把"短别名启发式"的 projectMarker 从 id
   * (随机后缀) 升级为 slug。可选方法,旧实现不实现也不会编译错(运行时
   * fallback 到 projectId)。
   */
  getProjectSlug?(projectId: string): string | undefined;
  isGithubExpressLocked?(projectId: string): boolean;
  /**
   * 返回「本分支已发布入口表」的 env 片段(CDS_PREVIEW_URL / CDS_SERVICE_URLS)。
   *
   * ContainerService 只做透传,不自己算 —— 算它需要 StateService(有效 profile 的
   * subdomain)与 config.previewDomain,而容器层刻意不依赖 StateService(避免循环导入)。
   * 唯一实现见 preview-entrypoints.resolveBranchEntrypointsEnv;index.ts 负责接线。
   * 可选方法:测试与旧适配器不实现时不注入该表(等同「未声明入口」)。
   */
  getPublishedEntrypointsEnv?(entry: BranchEntry, profileId: string): PublishedEntrypointsEnv | undefined;
  /** 跨项目引用解析（cross-project-refs）：容器层不认识别的项目，经适配器解析成公网地址 */
  resolveCdsRef?(entry: BranchEntry, raw: string): string | null;
  /**
   * 返回 infra 宿主端口该绑在哪几个地址上（见 services/infra-publish.ts）。
   *
   * 单独走适配器而不是在容器层直接读 env：网桥地址的**权威来源**是全局
   * customEnv 的 `CDS_DOCKER_HOST`，那份状态只有 StateService 拿得到，而容器层
   * 刻意不依赖 StateService（避免循环导入）。不实现时容器层退到只读
   * process.env 的同一份判定——退化后仍然是安全默认，不会退回裸绑全网卡。
   */
  getInfraPublishHosts?(): string[];
  storageBirthRequirements?(plan: DeploymentStoragePlan): StorageBirthRequirements;
  resolveProfileStorage?(entry: Pick<BranchEntry,'id'|'projectId'>,profile: BuildProfile): BuildProfile;
}

export class StoppedAppCleanupError extends Error {
  constructor(readonly reason: 'identity_unconfirmed' | 'target_changed' | 'state_unconfirmed' | 'inspect_unavailable'
    | 'removal_unconfirmed' | 'absence_unconfirmed') {
    super('未能确认旧服务已安全清理，已保留服务记录');
  }
}

export interface ContainerRemoveContext {
  stoppedApp?: Pick<ServiceState, 'containerId' | 'runtimeKind' | 'staticWeb' | 'creationIssued'>;
  beforeRemove?: () => Promise<void>;
  requiredRunningContainerId?: string;
  assertCurrent?: (step: string) => void;
  onProgress?: (step: 'admitted' | 'diagnostics-returned' | 'stop' | 'stop-returned' | 'rm' | 'rm-returned') => void;
  kind?: ContainerLifecycleIntentKind;
  reason?: string;
  projectId?: string | null;
  branchId?: string | null;
  profileId?: string | null;
  serviceId?: string | null;
  requestId?: string | null;
  operationId?: string | null;
  operationGeneration?: number;
  actor?: string | null;
  trigger?: string | null;
  operation?: string | null;
  source?: string | null;
  details?: Record<string, unknown>;
}

function isDockerNoSuchContainer(result: { stderr?: string; stdout?: string }): boolean {
  return /No such container:/i.test(`${result.stderr || ''}\n${result.stdout || ''}`);
}

function classifyRemoveCompletion(rmResult: { exitCode: number; stderr?: string; stdout?: string }): {
  severity: ServerEventSeverity;
  status: 'removed' | 'already-absent' | 'failed';
} {
  if (rmResult.exitCode === 0) return { severity: 'info', status: 'removed' };
  if (isDockerNoSuchContainer(rmResult)) return { severity: 'warn', status: 'already-absent' };
  return { severity: 'error', status: 'failed' };
}

interface WakeHttpConfirmation {
  expectedId: string;
  intervalSeconds: number;
  onConfirmed(check: () => Promise<boolean>): void;
}

/**
 * 仅供代理自动唤醒即将做 HTTP 就绪检查的本地容器。
 * 保留三次存活采样，并在应用就绪后核对启动代。没有证据时不能通过。
 */
export function createWakeHttpCheck(
  service: Pick<ServiceState, 'containerId' | 'hostPort' | 'runtimeKind' | 'staticWeb'>,
  profile: Pick<BuildProfile, 'readinessProbe'> | undefined,
): (WakeHttpConfirmation & { verify(): Promise<boolean> }) | undefined {
  const id = service.containerId;
  const intervalSeconds = profile?.readinessProbe?.intervalSeconds ?? 1;
  if (!profile || profile.readinessProbe?.noHttp || service.runtimeKind === 'static' || service.staticWeb
      || typeof id !== 'string' || !/^[a-f0-9]{12}(?:[a-f0-9]{52})?$/.test(id)
      || !(service.hostPort > 0) || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return undefined;
  let verify: (() => Promise<boolean>) | undefined;
  return {
    expectedId: id,
    intervalSeconds,
    onConfirmed(check: () => Promise<boolean>) { verify = check; },
    async verify() { return verify ? verify() : false; },
  };
}


/**
 * 2026-04-22 —— 热更新命令模板。enabled 时由 resolveProfileWithMode 优先应用。
 * 依据 hotReload.mode 生成 watcher 命令；mode='custom' 时用 hotReload.command。
 *
 * 为什么 dotnet-restart 比 dotnet-watch 可靠（见 types.ts HotReloadConfig 注释）：
 *   watch 的 hot-reload 偶尔只更新内存不重启进程，加上 MSBuild 增量编译有概率
 *   误判"项目引用未变"跳过 compile，会出现 DLL 里有新字符串、源码和 DLL 都对
 *   但运行进程加载的还是老字节码。dotnet-restart 的轮询脚本强制：
 *     1) 每次循环先 `dotnet clean` + `rm -rf bin obj`（cleanBeforeBuild=true）
 *     2) `dotnet build --no-incremental` 禁用增量编译
 *     3) kill 旧 PID + 等 wait 再起新进程，保证字节码一定重新加载
 */
export function resolveHotReloadCommand(profile: BuildProfile): string | null {
  const hr = profile.hotReload;
  if (!hr || !hr.enabled) return null;
  const port = profile.containerPort;
  const watchEnv = hr.usePolling ? 'DOTNET_USE_POLLING_FILE_WATCHER=1 CHOKIDAR_USEPOLLING=1 ' : '';
  switch (hr.mode) {
    case 'dotnet-run': {
      // 快路径：相信 MSBuild 增量 + dotnet run，文件变 → kill + 再跑。
      // 不 clean，不 --no-incremental；如需破缓存走清理按钮（force-rebuild）。
      const lines = [
        `set +e`,
        `STAMP=/tmp/cds-hr-${profile.id}-stamp`,
        `touch "$STAMP"`,
        `while true; do`,
        `echo "[hot-reload/${profile.id}] dotnet run (增量) at $(date +%T)"`,
        `touch "$STAMP"`,
        `dotnet run --urls http://0.0.0.0:${port} &`,
        `DOTNET_PID=$!`,
        `echo "[hot-reload/${profile.id}] pid=$DOTNET_PID"`,
        `while kill -0 $DOTNET_PID 2>/dev/null; do`,
        `  sleep 2`,
        `  CHANGED=$(find . -type f \\( -name "*.cs" -o -name "*.csproj" -o -name "*.json" \\) -not -path "*/bin/*" -not -path "*/obj/*" -newer "$STAMP" 2>/dev/null | head -1)`,
        `  if [ -n "$CHANGED" ]; then echo "[hot-reload/${profile.id}] change detected: $CHANGED"; break; fi`,
        `done`,
        `kill -TERM $DOTNET_PID 2>/dev/null || true; sleep 1; kill -KILL $DOTNET_PID 2>/dev/null || true`,
        `wait $DOTNET_PID 2>/dev/null || true`,
        `done`,
      ];
      return `${watchEnv}sh -c ${JSON.stringify(lines.join('; '))}`;
    }
    case 'dotnet-restart': {
      const clean = hr.cleanBeforeBuild !== false;
      const cleanStep = clean
        ? 'dotnet clean -v q >/dev/null 2>&1 || true; find . -type d \\( -name bin -o -name obj \\) -prune -exec rm -rf {} +;'
        : '';
      // 单行 shell 脚本（容器 command 一行串）：
      //   1) STAMP 文件记录上次 build 完成时间；用于 find -newer 判断是否有源码变更
      //   2) build 失败：sleep 10 重试（避免无限占 CPU）
      //   3) 启动 dotnet run 作为子进程，捕获 PID
      //   4) 每 2 秒 poll 一次：源码比 STAMP 新 → break 循环进入 kill+rebuild；
      //      或进程意外死亡 → break 进入重启
      //   5) SIGTERM + 1s 宽限 + SIGKILL，保证 dotnet 真死（不然端口会占着）
      const lines = [
        `set +e`,
        `STAMP=/tmp/cds-hr-${profile.id}-stamp`,
        `touch "$STAMP"`,
        `while true; do`,
        cleanStep,
        `echo "[hot-reload/${profile.id}] build start $(date +%T)"`,
        `dotnet build -c Debug --no-incremental -v m`,
        `BUILD_RC=$?`,
        `if [ $BUILD_RC -ne 0 ]; then echo "[hot-reload/${profile.id}] build failed rc=$BUILD_RC, retry in 10s"; sleep 10; continue; fi`,
        `touch "$STAMP"`,
        `dotnet run --no-build --urls http://0.0.0.0:${port} &`,
        `DOTNET_PID=$!`,
        `echo "[hot-reload/${profile.id}] started pid=$DOTNET_PID at $(date +%T)"`,
        `while kill -0 $DOTNET_PID 2>/dev/null; do`,
        `  sleep 2`,
        `  CHANGED=$(find . -type f \\( -name "*.cs" -o -name "*.csproj" -o -name "*.json" \\) -newer "$STAMP" 2>/dev/null | head -1)`,
        `  if [ -n "$CHANGED" ]; then echo "[hot-reload/${profile.id}] change detected: $CHANGED, restarting"; break; fi`,
        `done`,
        `kill -TERM $DOTNET_PID 2>/dev/null || true`,
        `sleep 1`,
        `kill -KILL $DOTNET_PID 2>/dev/null || true`,
        `wait $DOTNET_PID 2>/dev/null || true`,
        `done`,
      ];
      return `${watchEnv}sh -c ${JSON.stringify(lines.join('; '))}`;
    }
    case 'dotnet-watch':
      // 保留但不推荐。UI 上标红提示用户有 MSBuild 增量误判的风险。
      return `${watchEnv}dotnet watch run --non-interactive --urls http://0.0.0.0:${port}`;
    case 'pnpm-dev':
      return `${watchEnv}pnpm install --prefer-frozen-lockfile && pnpm dev --host 0.0.0.0 --port ${port}`;
    case 'vite':
      return `${watchEnv}pnpm install --prefer-frozen-lockfile && pnpm vite --host 0.0.0.0 --port ${port}`;
    case 'next-dev':
      return `${watchEnv}pnpm install --prefer-frozen-lockfile && pnpm next dev -p ${port}`;
    case 'custom':
      return hr.command ? `${watchEnv}${hr.command}` : null;
    default:
      return null;
  }
}

/**
 * Resolve a BuildProfile with active deploy mode overrides applied.
 * Returns a new profile object with command/dockerImage/env merged from the mode.
 *
 * 2026-04-22 —— hotReload 在最后叠加；enabled 时直接覆盖 command，
 * 让容器跑 watcher 命令而非一次性构建。
 */
export function resolveProfileWithMode(profile: BuildProfile): BuildProfile {
  const mode = profile.activeDeployMode;
  let resolved: BuildProfile = profile;
  if (mode && profile.deployModes?.[mode]) {
    const override = profile.deployModes[mode];
    // 2026-06-23 极速版：prebuilt 模式跳过 source mount(复用 prebuiltImage 语义),
    // containerPort 覆盖预构建镜像监听端口(api/admin 生产镜像 8080,与源码模式不同)。
    const willBePrebuilt = override.prebuilt ?? profile.prebuiltImage ?? false;
    resolved = {
      ...profile,
      // prebuilt 模式若未显式给 command,**不继承** baseline 的源码构建命令
      // (镜像里没有 SDK/源码,跑 baseline 命令必失败),置空 → runService 用镜像
      // 自带 ENTRYPOINT/CMD 启动。
      command: override.command ?? (willBePrebuilt ? '' : profile.command),
      dockerImage: deployModeImage(override) ?? profile.dockerImage,
      staticWeb: override.staticWeb ?? profile.staticWeb,
      env: override.env
        ? { ...profile.env, ...override.env }
        : profile.env,
      ...(override.prebuilt !== undefined ? { prebuiltImage: override.prebuilt } : {}),
      // 用 != null（非 !== undefined）：override.containerPort 为 null 时**不得**覆盖 baseline 真实端口，
      // 否则 docker run 拿到 null → `invalid containerPort: null`。合法端口恒为数字，永不为 null，故安全。
      ...(override.containerPort != null ? { containerPort: override.containerPort } : {}),
      // 极速版「逐组件回退主分支」:把本模式的 fallbackImage 一并带出,供 runService 在
      // 本 commit 无该组件镜像时回退（path-filter 只构建改动组件,某些 commit 缺镜像）。
      ...(override.fallbackImage !== undefined ? { fallbackImage: override.fallbackImage } : {}),
      // CI 构建输入范围随模式带出（镜像是哪个模式产的，范围就归哪个模式）。
      ...(override.buildScope !== undefined ? { buildScope: override.buildScope } : {}),
    };
  }
  // 极速版(prebuilt)不跑 hot reload watcher —— 镜像里是编译产物,没有源码可 watch。
  if (resolved.prebuiltImage) {
    return resolved;
  }
  // Hot reload 优先级最高
  const hrCmd = resolveHotReloadCommand(resolved);
  if (hrCmd) {
    return { ...resolved, command: hrCmd };
  }
  return resolved;
}

/**
 * 极速版镜像缺失/拉取失败时，挑一个「源码编译」部署模式做自动回退（用户 2026-06-24 决策：
 * express 失败自动回退源码编译，宁慢必成，根治「极速版永远不极速 / 部署出现异常打不开」）。
 *
 * CI 按 path-filter 只构建改动的组件，所以任何不同时改 prd-api + prd-admin 的分支都会缺
 * ≥1 个组件的 sha 镜像 → express docker pull 404。与其硬失败，不如自动切到本 profile 里
 * 一个非 prebuilt 的部署模式，从源码在 CDS 本机编译跑起来。
 *
 * 选择规则：在 deployModes 里挑 prebuilt!==true 的模式（**不**要求该模式自带 command ——
 * 有些源码/static 模式只覆盖 env/元数据、command 继承 baseline，resolveProfileWithMode 仍能
 * 正确跑起来，Codex P2「Allow fallback modes to inherit baseline commands」）；跳过当前
 * （失败的）模式；按常见源码模式名 static/source/dev/build 优先，否则取第一个。command 是否
 * 真的解析得到，由 resolveEffectiveProfile 解析后那道 `srcProfile.command` 检查兜底——解析不出
 * command 才不挂回退（维持硬失败，不假装能跑）。找不到任何非 prebuilt 模式返回 null。
 *
 * 纯函数，export 给单测。
 */
export function pickSourceFallbackMode(
  deployModes: Record<string, DeployModeOverride> | undefined,
  currentMode: string | undefined | null,
): string | null {
  if (!deployModes) return null;
  const candidates = Object.entries(deployModes).filter(
    ([name, ov]) => ov.prebuilt !== true && name !== currentMode,
  );
  if (candidates.length === 0) return null;
  const preferred = ['static', 'source', 'dev', 'build'];
  for (const p of preferred) {
    const hit = candidates.find(([name]) => name.toLowerCase() === p);
    if (hit) return hit[0];
  }
  return candidates[0][0];
}

/**
 * 2026-06-23 极速版 —— 解析 dockerImage 里的部署期模板变量。
 *
 * 极速版镜像 tag 由 commit SHA 决定（CI 按 `github.sha` 推 `sha-<SHA>` tag），
 * 必须在拿到具体分支上下文时才能确定。支持:
 *   - `${CDS_COMMIT_SHA}`  → **优先 branch.ciTargetSha**，退而 branch.githubCommitSha
 *   - `${CDS_BRANCH_SLUG}` → 分支名 slugify（与 CI 的 branch-<slug> 移动 tag 对齐）
 *
 * 为何优先 ciTargetSha（Bugbot High: prebuilt image tag ignores ciTargetSha）：
 *   ciTargetSha 是「CI 真正构建出镜像的那个 commit」的 SSOT；githubCommitSha 只是
 *   「最近一次 push 的 commit」，会被 docs-only push / 被闸门拦下的 check_run 重跑悄悄推进，
 *   而它们并不产生新镜像。若用 githubCommitSha 渲染 tag，会拉到错 SHA 的镜像或静默回退
 *   branch-main，使预览与已就绪的 CI 产物不一致。故极速版 tag 锁定 ciTargetSha。
 *   ciTargetSha 未设（如从未走过 CI 的分支）时退回 githubCommitSha，行为不变。
 *
 * 纯函数,export 给单测用。无模板变量时原样返回。
 */
export function resolveImageTemplate(image: string | undefined, branch?: BranchEntry): string | undefined {
  if (!image || image.indexOf('${') === -1) return image;
  const sha = branch?.ciTargetSha || branch?.githubCommitSha || '';
  const slug = slugifyBranchForImage(branch?.branch || '');
  return image
    .replace(/\$\{CDS_COMMIT_SHA\}/g, sha)
    .replace(/\$\{CDS_BRANCH_SLUG\}/g, slug);
}

/**
 * 分支名 → 镜像 tag slug。**必须与 CI 的 `.github/workflows/branch-image.yml` 经
 * docker/metadata-action `type=ref,event=branch,prefix=branch-` 推送的 tag 一致**,
 * 否则 path-filter 跳过某组件时 `branch-${CDS_BRANCH_SLUG}` 回退会找不到本分支镜像
 * （Codex P2: align branch-image fallback slugging）。docker/metadata-action 的 sanitizeTag:
 *   - 只把**不属于 Docker tag 合法字符集** `[A-Za-z0-9._-]` 的连续序列替换为 '-';
 *   - **保留大小写**、保留 '_' 和 '.'（不像旧实现那样小写 + 改写 '_'/'.'）;
 *   - 例: `my/branch`→`my-branch`、`Codex/fix`→`Codex-fix`、`release/v1.2`→`release-v1.2`。
 * 额外去掉前导 '.'/'-'(Docker tag 不能以它们开头) + 截到 128 字符上限。
 */
export { slugifyBranchForImage };

/**
 * Merge a branch-level BuildProfileOverride onto the shared baseline profile.
 * Only fields set in the override take effect; env is key-wise merged on top
 * of the baseline (override wins per key). Returns a NEW object — the baseline
 * is never mutated.
 */
/**
 * 剥掉 branch override 里值为 `null` 的顶层字段。`null` 是历史上「该继承 baseline」的哨兵
 * （极速版把 `containerPort`/`dockerImage`/`command` 持久化成 null，表示「走 mode 层 / 继承」），
 * **不是真实值**。下游各读取点历史上 `??` / `!= null` / `!== undefined` 混用——只要有一处用
 * `!== undefined`，null 就会覆盖 baseline 的结构字段：
 *   - `containerPort: null` → `docker run` 拿到 null → `invalid containerPort: null`
 *   - `dockerImage: null`   → 空镜像 → `docker run "" sh` → 把命令 `sh` 当镜像 → `sh:latest` 拉取失败
 * 这就是「修一处过一次 CI、换条解析路径又炸」的打地鼠根源。统一在所有 merge 入口剥一次 null，
 * 所有 `!== undefined` 判定自然回归正确，整类 null-覆盖 bug 一次性消失（不必逐字段补 `!= null`）。
 * 也覆盖**存量**持久化进 state 的 null override，无需数据迁移。纯函数，export 给单测。
 */
export function sanitizeProfileOverride(override?: BuildProfileOverride): BuildProfileOverride | undefined {
  if (!override) return override;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(override)) {
    if (v === null) { changed = true; continue; }
    out[k] = v;
  }
  return changed ? (out as BuildProfileOverride) : override;
}

export function applyProfileOverride(baseline: BuildProfile, rawOverride?: BuildProfileOverride): BuildProfile {
  const override = sanitizeProfileOverride(rawOverride);
  if (!override) return baseline;
  return {
    ...baseline,
    ...(override.staticWeb !== undefined ? { staticWeb: override.staticWeb } : {}),
    ...(override.dockerImage !== undefined ? { dockerImage: override.dockerImage } : {}),
    ...(override.command !== undefined ? { command: override.command } : {}),
    ...(override.containerWorkDir !== undefined ? { containerWorkDir: override.containerWorkDir } : {}),
    // != null：branch override 的 containerPort 为 null（极速版端口走 mode override，本层留 null）时
    // **不得**覆盖 baseline 真实端口 → 根治 `docker: invalid containerPort: null`（prd-agent-main 等）。
    ...(override.containerPort != null ? { containerPort: override.containerPort } : {}),
    ...(override.pathPrefixes !== undefined ? { pathPrefixes: override.pathPrefixes } : {}),
    ...(override.dependsOn !== undefined ? { dependsOn: override.dependsOn } : {}),
    ...(override.resources !== undefined ? { resources: override.resources } : {}),
    ...(override.activeDeployMode !== undefined ? { activeDeployMode: override.activeDeployMode } : {}),
    ...(override.startupSignal !== undefined ? { startupSignal: override.startupSignal } : {}),
    ...(override.readinessProbe !== undefined ? { readinessProbe: override.readinessProbe } : {}),
    ...(override.dbScope !== undefined ? { dbScope: override.dbScope } : {}),
    ...(override.dbInit !== undefined ? { dbInit: override.dbInit } : {}),
    ...(override.entrypoint !== undefined ? { entrypoint: override.entrypoint } : {}),
    // 手动多出口（分支档）：命名子域与用户入口都可以按分支覆盖。空串 subdomain 是
    // 「本分支取消命名 URL」的显式意图，必须照样覆盖掉 baseline，不能当没写。
    ...(override.subdomain !== undefined ? { subdomain: override.subdomain } : {}),
    ...(override.webEntry !== undefined ? { webEntry: override.webEntry } : {}),
    env: override.env
      ? { ...(baseline.env || {}), ...override.env }
      : baseline.env,
  };
}

/**
 * Resolve the final effective profile for a specific branch deployment.
 *
 * Merge order (later wins per field):
 *   1. baseline BuildProfile         — the shared public definition
 *   2. branch-level override         — BranchEntry.profileOverrides[profileId]
 *   3. deploy-mode override          — profile.deployModes[activeDeployMode]
 *
 * 2026-05-14：用户明确选择「项目默认运行模式只在创建分支时拷贝一次」
 * （保留旧 UI 承诺「不改已有分支」）。因此这里**不再**读
 * Project.defaultDeployModes 做实时回退——项目默认由 branches.ts 的
 * applyProjectDefaultDeployModes() 在建分支时写进 branch.profileOverrides，
 * 之后就是普通的分支级 override，本函数只认 branch override + baseline。
 */
export function resolveEffectiveProfile(
  profile: BuildProfile,
  branch?: BranchEntry,
  options: { preserveImageTemplates?: boolean } = {},
): BuildProfile {
  const branchOverride = branch?.profileOverrides?.[profile.id];
  const withBranchOverride = applyProfileOverride(profile, branchOverride);
  const withMode = resolveProfileWithMode(withBranchOverride);
  // 2026-06-23 极速版：deploy-mode 解析完后,把 dockerImage / fallbackImage 里的
  // ${CDS_COMMIT_SHA} 等模板变量按当前分支上下文替换。无模板变量时是 no-op。
  // fallbackImage 可为字符串或有序数组(逐组件回退链),逐元素解析。
  const resolveImage = (image: string | undefined) => options.preserveImageTemplates ? image : resolveImageTemplate(image, branch);
  const resolvedImage = resolveImage(withMode.dockerImage);
  const resolvedFallback = Array.isArray(withMode.fallbackImage)
    ? withMode.fallbackImage.map((f) => resolveImage(f) || f)
    : resolveImage(withMode.fallbackImage);
  const imageChanged = resolvedImage !== withMode.dockerImage;
  const fallbackChanged = JSON.stringify(resolvedFallback) !== JSON.stringify(withMode.fallbackImage);
  let resolved = (imageChanged || fallbackChanged)
    ? {
        ...withMode,
        dockerImage: resolvedImage || withMode.dockerImage,
        ...(withMode.fallbackImage !== undefined ? { fallbackImage: resolvedFallback } : {}),
      }
    : withMode;

  // 2026-06-24 极速版自动回退源码编译：若解析出的是极速版(prebuilt)profile，**从 baseline**
  // 额外解析一个源码编译 profile 挂到 sourceFallbackProfile，供 runService 在镜像拉不到时
  // 直接切过去（baseline 解析保证 dockerImage=源码基础镜像、command=源码构建、端口正确，
  // 不会误继承极速版的 sha 镜像/8080 端口）。仅 prebuilt 时计算；递归一层即止（源码 profile
  // 非 prebuilt，不会再触发本分支）。
  if (resolved.prebuiltImage) {
    const srcMode = pickSourceFallbackMode(profile.deployModes, resolved.activeDeployMode);
    if (srcMode) {
      // 关键：源码回退 profile **从 baseline 结构字段起步**（dockerImage / containerPort /
      // deployModes），强制 activeDeployMode=srcMode + prebuiltImage=false，再 resolveProfileWithMode
      // 解析该源码模式 + 解析镜像模板。
      // 为什么不套 branch override 的结构字段：生产里 branch.profileOverrides 是按极速版 pin 的
      //   - activeDeployMode=express（会把模式锁回 express，回退又变 prebuilt 被拒）
      //   - containerPort=null（极速版端口走 mode override，override 层是 null）→ docker run
      //     报 `invalid containerPort: null`
      //   - dockerImage=sha 模板 → 源码构建误用 sha 基础镜像
      // 这些都是极速版专属值，并进源码构建必坏。**只并入 override 的 env**（运行时配置如连库串），
      // 结构字段一律用 baseline。手动解析亦自然杜绝无限递归。
      const srcBase = {
        ...profile,
        env: branchOverride?.env ? { ...(profile.env || {}), ...branchOverride.env } : profile.env,
        activeDeployMode: srcMode,
        prebuiltImage: false,
        // Bugbot Medium「Hot reload taints source fallback」：回退要的是「宁慢必成」的编译-运行，
        // 不是 dev watcher。baseline 若开了 hotReload，resolveProfileWithMode 会把源码构建命令换成
        // watcher → 回退跑成热加载而非发布版。关掉 hotReload，强制走 static/source 的编译命令。
        hotReload: undefined,
      };
      const srcResolved = resolveProfileWithMode(srcBase);
      const srcImg = resolveImage(srcResolved.dockerImage);
      const srcProfile = srcImg !== srcResolved.dockerImage
        ? { ...srcResolved, dockerImage: srcImg || srcResolved.dockerImage }
        : srcResolved;
      if (!srcProfile.prebuiltImage && srcProfile.command && srcProfile.command.trim()) {
        resolved = { ...resolved, sourceFallbackProfile: srcProfile };
      }
    }
  }
  return resolved;
}

/** 把 BuildProfile.fallbackImage(string | string[] | undefined) 规整为有序候选数组。 */
export { normalizeFallbackImages } from './prebuilt-reuse.js';

/**
 * 2026-06-24 发布探活分阶段（R4）。发布(部署)首启可能很慢（构建/迁移/JVM 暖机），
 * 给足探测时间避免被探活超时误杀；运行期重启/唤醒不走这里，保持各 profile 自己的短超时。
 * 下限解析优先级：项目覆盖 > 系统默认 > 1200 兜底。纯函数，可单测。
 */
export function resolveDeployReadinessFloorSeconds(
  systemDefault: number | null | undefined,
  projectOverride: number | null | undefined,
): number {
  if (typeof projectOverride === 'number' && projectOverride > 0) return projectOverride;
  if (typeof systemDefault === 'number' && systemDefault > 0) return systemDefault;
  return 1200;
}

/**
 * 把就绪探测 timeout 抬到部署下限（取 max），其余字段(path/interval/noHttp)原样保留。
 * 只在部署路径调用；返回新对象不改原 probe。floor<=0 时原样返回。
 */
export function applyDeployReadinessFloor(
  probe: ReadinessProbe | undefined,
  floorSeconds: number,
): ReadinessProbe | undefined {
  if (!(floorSeconds > 0)) return probe;
  const current = probe?.timeoutSeconds ?? 0;
  if (current >= floorSeconds) return probe;
  return { ...(probe ?? {}), timeoutSeconds: floorSeconds };
}

// missingEnvTemplates 迁到 env-provenance.ts(波2:溯源解析需要同一份校验,单处 SSOT)。

/** docker stats 单容器瞬时值(2026-05-04 Phase B) */
export interface ContainerStats {
  name: string;
  /**
   * 容器短 ID。同名重建时它会变——这是判断「换了个容器」的唯一可靠信号。
   * 累计计数器只在新值变小时才暴露重建；新容器抢先跑量时差值仍为正，
   * 不看 ID 就会记出一个巨大的假速率尖峰。
   */
  id: string;
  /** 0-100,可超过 100(多核场景);UI 显示时按 cores 归一 */
  cpuPercent: number;
  memUsedBytes: number;
  memLimitBytes: number;
  memPercent: number;
  /** 容器生命周期累计;前端做 ring buffer 算 delta 才能得到瞬时速率 */
  netRxBytes: number;
  netTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  pids: number;
  pidsKnown?: boolean;
}

/** 把 docker stats 输出的 "1.234MiB" / "5.6kB" / "2.1GiB" 解析为 bytes */
function parseDockerSize(s: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B|B)?$/i.exec(s.trim());
  if (!m) return 0;
  const value = parseFloat(m[1]);
  if (!Number.isFinite(value)) return 0;
  const unit = (m[2] || 'B').toUpperCase();
  // docker 用 IEC(KiB=1024)和 SI(kB=1000)混用,docker stats 默认 IEC。
  // 我们统一按 IEC 解析(差距 ~2.4%,UI 展示用不到精确)。
  const multipliers: Record<string, number> = {
    'B': 1,
    'KIB': 1024, 'KB': 1024,
    'MIB': 1024 ** 2, 'MB': 1024 ** 2,
    'GIB': 1024 ** 3, 'GB': 1024 ** 3,
    'TIB': 1024 ** 4, 'TB': 1024 ** 4,
  };
  return value * (multipliers[unit] || 1);
}

function parseFloatSafe(s: string): number {
  const n = parseFloat(s.trim());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Bug D fix(2026-05-10) — profile 容器 docker network alias 计算。
 *
 * 输入:profile.id(如 'imp-api-mdimp' / 'mysql-mdimp' / 'web-2')和 entry.projectId
 * (用来去掉项目后缀)。
 *
 * 输出:alias 列表,**保证不空**(profile.id 永远是第一个 alias)。可能多于一个:
 *   - 'imp-api-mdimp' + 'imp-api'(去掉项目后缀产生的短名)
 *   - 'mysql-mdimp'   + 'mysql'
 *   - 'web-2'         + 'web-2'(没有项目后缀,只有自己)
 *
 * 去后缀两条路(结果并入同一 Set,profile.id 永远是第一个 alias):
 *   1) 单段启发式(旧):剥掉最后一个连字符段,覆盖「后缀是 projectId/slug 前几位」
 *      的模糊匹配(如 tail=`mdimp` vs marker=`mdimp`,或 tail 是 marker 前缀)。
 *   2) 完整 marker 后缀剥离(新,2026-07):沿连字符边界切,若「切点之后 normalize
 *      后 == 某个完整 normalizedMarker」,则切点之前的 head 就是裸 `<svc>`。这条
 *      专治「项目 slug 自带连字符」(prd-agent):`llmgw-prd-agent → llmgw`、
 *      `llmgw-serve-prd-agent → llmgw-serve`、`api-prd-agent → api`;head 本身
 *      可含连字符也正确。marker 可能是 id 也可能是 slug(已 normalize),任一命中即可。
 *
 * 边界:
 *   - profile.id 不含 '-' → 只有自己一个 alias
 *   - 去后缀后等于 profile.id 自己(去重)→ 只返回 profile.id
 *
 * 这是纯函数,export 出来给 unit test 用。
 */
export function computeProfileAliases(
  profileId: string,
  projectMarkers: string | string[],
): string[] {
  const aliases = new Set<string>();
  if (profileId) aliases.add(profileId);

  // Bug D-residual followup(2026-05-10):callers 传的"项目标识"可能是
  // project.id(随机后缀如 `defd4695ab5f`)也可能是 project.slug(可读名如
  // `mdimp`)。若 profile.id 形如 `mysql-mdimp` 但传入的 projectMarker 是
  // `defd4695ab5f`,startsWith 比对永远 false → 短别名 `mysql` 永远加不上。
  // 这里把 projectMarkers 标准化成数组,任一 marker 命中即可,鲁棒覆盖
  // (id, slug, [id, slug]) 三种调用方式,旧调用方零改动。
  const markers = Array.isArray(projectMarkers) ? projectMarkers : [projectMarkers];
  const normalizedMarkers = markers
    .map((m) => (m || '').toLowerCase().replace(/[^a-z0-9]+/g, ''))
    .filter((m) => m.length > 0);

  const lastDashIdx = profileId.lastIndexOf('-');
  if (lastDashIdx > 0 && lastDashIdx < profileId.length - 1) {
    const head = profileId.slice(0, lastDashIdx);
    const tail = profileId.slice(lastDashIdx + 1);
    const tailNorm = tail.toLowerCase();
    const tailWellFormed =
      tail.length > 0 &&
      tail.length <= 12 &&
      /^[a-z0-9]+$/.test(tailNorm);
    const looksLikeProjectMarker =
      tailWellFormed &&
      normalizedMarkers.some(
        (m) => m.startsWith(tailNorm) || tailNorm === m.slice(0, tail.length),
      );
    if (looksLikeProjectMarker && head.length >= 2) {
      aliases.add(head);
    }
  }

  // 完整 marker 后缀剥离:沿连字符边界切,找到「切点之后 normalize 后恰好等于某个
  // 完整 normalizedMarker」的切点,把切点之前的 head 作为裸 <svc> 加入。marker 自带
  // 连字符(prd-agent)时,单段启发式够不到,靠这里补。head 可含连字符(llmgw-serve)。
  const segments = profileId.split('-');
  for (let cut = 1; cut < segments.length; cut++) {
    const head = segments.slice(0, cut).join('-');
    if (head.length < 2) continue;
    const rest = segments.slice(cut).join('-').toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (rest.length > 0 && normalizedMarkers.includes(rest)) {
      aliases.add(head);
    }
  }
  return Array.from(aliases);
}

/**
 * 源码构建/安装类命令（pnpm install、vite build、dotnet publish 等）是一次性的
 * CPU 爆发；同机几十个分支预览共享一颗 CPU 时，一次编译能把核占满、把正在跑的
 * 预览和 CDS 代理都饿住（表现为预览根文档卡几十秒）。这里给这些 build 动词降
 * 调度优先级（`nice`），让编译"有空就全速、有人抢就让路"。
 *
 * 注意与 2026-05-28「不给容器加任何 docker 资源限制(--cpus/--memory)」的约定不冲突：
 * `nice` 只是进程调度优先级，不是硬上限——CPU 空闲时构建仍跑满，只有在争抢时才让
 * 步给正常优先级的预览/代理。长时间运行的 serve 命令（dev/start/serve/node 等）
 * 不在下表，保持正常优先级，预览本身不被降速。
 *
 * 由 `CDS_BUILD_NICE` 控制：默认 10；设为 0/off/false 关闭。极速版预构建镜像
 * （走镜像 ENTRYPOINT、无 sh -c command）天然不经过这里。
 */
const BUILD_NICE_VERBS = [
  'pnpm install', 'pnpm i', 'pnpm ci', 'pnpm run build', 'pnpm build',
  'npm install', 'npm ci', 'npm run build',
  'yarn install', 'yarn build', 'yarn run build',
  'vite build', 'next build', 'tsc',
  'dotnet restore', 'dotnet build', 'dotnet publish',
  'cargo build', 'cargo install', 'go build', 'go install',
  'webpack', 'rollup',
];

export function buildNiceLevel(): number {
  const raw = (process.env.CDS_BUILD_NICE ?? '10').trim().toLowerCase();
  if (raw === '' || raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 0;
  return Math.min(n, 19);
}

export function niceBuildCommands(command: string): string {
  const n = buildNiceLevel();
  if (!n || !command) return command;
  // 幂等：已处理过的命令(含 NICE= 前导定义)原样返回，避免重复包裹。
  if (command.includes('NICE=$(command -v nice')) return command;
  let out = command;
  let touched = false;
  for (const verb of BUILD_NICE_VERBS) {
    const esc = verb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 命中处于词边界、尚未被 $NICE 前缀包裹、且 verb 后是空白/结尾/管道分隔的 build 动词。
    const re = new RegExp(`(?<![\\w-])(?<!\\$NICE )(${esc})(?=\\s|$|[&|;)])`, 'g');
    out = out.replace(re, (m) => { touched = true; return `$NICE ${m}`; });
  }
  if (!touched) return command;
  // 在命令最前定义 NICE：镜像里有 nice 才用(busybox/coreutils 普遍自带)，没有则降级为空，
  // 绝不因某个镜像缺 nice 而让构建启动失败(no-rootless-tree：不假定能力存在，缺什么就降级)。
  return `NICE=$(command -v nice >/dev/null 2>&1 && echo 'nice -n ${n}'); ${out}`;
}

const LOG_OBSERVATION_TIMEOUT_MS = 7000;
const LOG_DIAGNOSTIC_LIMIT = 4096;

// Docker stderr may contain the application's own output and credentials.
// Keep only known diagnostic phrases, never arbitrary substrings or exception text.
function logFailureEvidence(started: number, result?: ExecResult, cause?: unknown) {
  const common = {
    operation: 'docker.logs', attempt: 1, timeoutMs: LOG_OBSERVATION_TIMEOUT_MS,
    startedAt: new Date(started).toISOString(), elapsedMs: Math.max(0, Date.now() - started),
  };
  if (!result) {
    const error = cause instanceof ObservationExecutionError ? cause : undefined;
    const timing = error?.timing;
    const stage = timing?.phase === 'queued' || timing?.phase === 'running' ? timing.phase : 'execution';
    const signature = error && ['capacity', 'deadline', 'cancelled', 'unavailable', 'cleanup', 'closed', 'callback'].includes(error.code)
      ? error.code : 'transport_unconfirmed';
    return { ...common, received: false, stage, signature, exitCode: null,
      ...(timing && Number.isSafeInteger(timing.queuedMs) && Number.isSafeInteger(timing.runningMs)
        ? { queuedMs: timing.queuedMs, runningMs: timing.runningMs } : {}) };
  }
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stdoutBytes = Buffer.byteLength(stdout);
  const stderrBytes = Buffer.byteLength(stderr);
  const perStream = LOG_DIAGNOSTIC_LIMIT / 2;
  const tail = (value: string) => Buffer.from(value.slice(-perStream)).subarray(-perStream).toString('utf8').toLowerCase();
  const signatures = [
    ['permission denied', 'permission_denied'], ['access denied', 'permission_denied'],
    ['cannot connect to the docker daemon', 'daemon_unreachable'], ['connection refused', 'daemon_unreachable'],
    ['timed out', 'timeout'], ['deadline exceeded', 'timeout'], ['i/o timeout', 'timeout'],
    ['no such container', 'container_not_found'], ['logging driver does not support reading', 'unsupported_driver'],
    ['no space left on device', 'storage_full'], ['too many open files', 'descriptor_limit'],
  ] as const;
  // The final line is often the only useful information. Inspect both tails
  // before checking a known Docker error prefix, never keep the raw text.
  const classify = (value: string) => {
    const suffix = tail(value);
    return signatures.find(([phrase]) => suffix.includes(phrase))
      ?? signatures.find(([phrase]) => new RegExp('^(?:Error response from daemon: |docker: |daemon )?' + phrase, 'i').test(value));
  };
  const fromError = classify(stderr);
  const match = fromError ?? classify(stdout);
  return { ...common, received: true, stage: 'command', exitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode : null,
    stderrBytes, stdoutBytes, sampleLimit: LOG_DIAGNOSTIC_LIMIT,
    truncated: stderrBytes > perStream || stdoutBytes > perStream, omitted: 'untrusted-command-output',
    signature: match?.[1] ?? (stderrBytes || stdoutBytes ? 'unclassified' : 'empty_output'),
    ...(match && { diagnostic: match[0], channel: fromError ? 'stderr' : 'stdout' }) };
}

export class ContainerLogReadError extends Error {
  constructor(readonly reason: 'missing' | 'unavailable', readonly observation?: ReturnType<typeof logFailureEvidence>) {
    super(reason === 'missing' ? '目标容器不存在。' : '容器日志暂时不可用，请稍后重试。');
  }
}

export class ContainerStopUnconfirmedError extends Error {
  constructor(readonly running: boolean | undefined) {
    super('容器停止结果未确认，请查看状态并重试');
    this.name = 'ContainerStopUnconfirmedError';
  }
}

export class ContainerRemovalPrerequisiteError extends Error {
  constructor() { super('旧入口已失效或身份未确认，保留未发布候选'); }
}

type MemoryHoldReason = 'running' | 'restarting' | 'created' | 'identity-unconfirmed' | 'observation-unconfirmed'
  | 'creation-unconfirmed' | 'scan-budget' | 'active-or-changed';

export class ContainerService {
  private staticSites?: StaticWebService;
  private readonly stoppedStaticSites = new Map<string, { runtime: import('../types.js').StaticWebRuntime; port: number }>();

  private forgetStoppedStaticSiteName(name: string): void {
    for (const [id, site] of this.stoppedStaticSites) if (site.runtime.serviceName === name) this.stoppedStaticSites.delete(id);
  }

  private staticWebService(): StaticWebService {
    return this.staticSites ??= new StaticWebService({
      rootDirectory: path.join(this.config.repoRoot, '.cds-static-previews'),
      resolveUpstream: (identity, profileId) => {
        const active = this.networkResolver?.getServiceRuntime?.(identity.branchId, profileId);
        return active && active.hostPort > 0 ? { host: '127.0.0.1', port: active.hostPort } : undefined;
      },
      exportFiles: async (image, imagePath, destination, check, identity) => {
        const shell = this.qualifiedShell(check);
        const name = `cds-static-export-${randomBytes(12).toString('hex')}`;
        // No source, data or anonymous image volume may be attached to this stopped exporter.
        const plan = profileStoragePlan({ id: identity.branchId, projectId: identity.projectId, worktreePath: this.config.repoRoot },
          { id: name, name, projectId: identity.projectId, dockerImage: image, workDir: '.', containerPort: 80, prebuiltImage: true, cacheMounts: [] }, this.config);
        const fixed = await resolveStorageImage(shell, image, plan, true, this.registryCredentials);
        let id: string | undefined;
        try {
          check();
          const result = await shell.exec(`docker create --read-only --network none --name ${this.shellQuote(name)} ${this.appLabels(identity.projectId, identity.branchId, identity.profileId, 'static-export')} ${this.shellQuote(fixed)}`);
          if (result.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(result.stdout.trim())) throw new Error('静态产物导出身份未确认');
          id = result.stdout.trim();
          await this.inspectCreatedStorageContainer(shell, id, name, fixed, plan);
          check();
          const copied = await shell.exec(`docker cp ${this.shellQuote(`${id}:${imagePath.replace(/\/$/, '')}/.`)} ${this.shellQuote(destination)}`, { timeout: 60_000 });
          if (copied.exitCode !== 0) throw new Error('静态产物读取失败，请检查镜像中的前端目录');
          check();
        } finally {
          if (id) await this.cleanupTemporaryContainer(id, { id: identity.branchId, projectId: identity.projectId } as BranchEntry, identity.profileId);
        }
      },
    });
  }

  async restoreStaticWebRuntimes(branches: readonly BranchEntry[]): Promise<void> {
    const restored = new Set<string>();
    const tasks: { keys: string[]; run: () => Promise<void> }[] = [];
    const seen = new Set<string>();
    const shared = new Set<string>();
    for (const branch of branches) for (const service of Object.values(branch.services)) {
      if (branch.executorId && this.config.mode !== 'executor') continue;
      const refs = serviceRuntimeRefs(service).filter(runtime =>
        runtime.staticWeb && (runtime === service || runtime === service.servingRuntime));
      if (!refs.length) continue;
      // Preserve current/serving order within a service. Conflicting records must
      // retain their original order too, including a retry after an earlier failure.
      const keys = [...new Set(refs.flatMap(r => [
        'id:' + r.staticWeb!.id, 'name:' + r.staticWeb!.serviceName, 'port:' + r.hostPort,
      ]))];
      for (const key of keys) {
        if (seen.has(key)) shared.add(key);
        seen.add(key);
      }
      const run = async () => {
        for (const runtime of refs) {
          if (!runtime.staticWeb || restored.has(runtime.staticWeb.id)) continue;
          try {
            if (runtime.staticWeb.branchId !== branch.id || runtime.staticWeb.projectId !== branch.projectId
              || runtime.staticWeb.profileId !== service.profileId || runtime.containerId !== runtime.staticWeb.id) throw new Error('静态预览恢复归属不一致');
            if (branch.archive || branch.retirementNeedsDeploy || retiredExtraIds(branch).includes(service.profileId)
              || ['idle', 'stopped', 'stopping'].includes(service.status)) {
              this.stoppedStaticSites.set(runtime.staticWeb.id, { runtime: runtime.staticWeb, port: runtime.hostPort });
            } else await this.staticWebService().start(runtime.staticWeb, runtime.hostPort);
            restored.add(runtime.staticWeb.id);
          } catch (error) {
            if (runtime.containerName === service.containerName) {
              service.status = 'error'; service.errorMessage = '静态预览恢复失败，请重新部署该服务';
            }
            this.recordContainerEvent({ severity: 'error', source: 'static-web', action: 'static.restore.failed',
              projectId: branch.projectId, branchId: branch.id, profileId: service.profileId,
              message: '静态预览恢复失败，该站点需要重新部署', error: { message: (error as Error).message } });
          }
        }
      };
      tasks.push({ keys, run });
    }

    // One ordered queue for overlapping resources. Other sites can start
    // independently. Each site already has a bounded batch of file operations.
    const serial: Array<() => Promise<void>> = [];
    const independent: Array<() => Promise<void>> = [];
    for (const { keys, run } of tasks) {
      (keys.some(key => shared.has(key)) ? serial : independent).push(run);
    }
    if (serial.length) independent.unshift(async () => { for (const run of serial) await run(); });
    let cursor = 0;
    const worker = async () => {
      while (cursor < independent.length) await independent[cursor++]();
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(2, independent.length) }, worker));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  async closeStaticWebRuntimes(): Promise<void> { await this.staticSites?.close(); }

  private readonly runtimePhaseOwners = new Map<string, { owner: DeploymentPhaseOwner; check?: () => void }>();
  private recoveredMemoryAfterKey?: string;
  private lastMemoryScan?: { completedAt: string; released: number; retained: number; retainedByReason: Partial<Record<MemoryHoldReason, number>> };
  get deploymentMemoryReconciliation() { return this.lastMemoryScan; }

  /** 冷恢复与已确认结束的创建共用同一真实盘点；未知或在途创建不能仅凭缺席快照释放。 */
  async reconcileDeploymentMemoryReservations(branches: readonly BranchEntry[], options: {
    creationSettled: (owner: DeploymentPhaseOwner, runtime: import('../types.js').ServiceRuntimeRef) => boolean;
    recoveredOnly?: boolean;
  } = { creationSettled: () => false }): Promise<{ released: string[]; retained: string[] }> {
    if (isPreviewInstance()) return { released: [], retained: deploymentPhaseBudget.memorySnapshot().map(item => item.key) };
    const deadline = performance.now() + 15_000;
    let checked = 0;
    const refs = new Map<string, { entry: BranchEntry; profileId: string; runtime: import('../types.js').ServiceRuntimeRef } | null>();
    for (const entry of branches) for (const service of Object.values(entry.services)) for (const runtime of serviceRuntimeRefs(service)) {
      const previous = refs.get(runtime.containerName);
      if (refs.has(runtime.containerName) && (!previous || previous.entry.id !== entry.id
        || previous.entry.projectId !== entry.projectId || previous.profileId !== service.profileId)) refs.set(runtime.containerName, null);
      else refs.set(runtime.containerName, { entry, profileId: service.profileId, runtime: runtimeRef(runtime) });
    }
    const holds = new Map<string, MemoryHoldReason>();
    const result = await deploymentPhaseBudget.reconcileMemoryReservations(async (key, owner, containerId) => {
      let item = refs.get(key);
      // 冷恢复预约可能比服务记录活得更久：替换/清理会移走旧引用，不能因此永远漏回收。
      // 只使用预约捕获的不可变CID，不以可复用名称或服务状态推断Docker已终结。
      if (containerId && item !== null) {
        const entry = branches.find(branch => branch.id === owner.branchId && branch.projectId === owner.projectId);
        if (entry && owner.profileId && entry.services[owner.profileId]) item = {
          entry, profileId: owner.profileId, runtime: { containerName: key, containerId, hostPort: 0 },
        };
      }
      if (!item || item.entry.id !== owner.branchId || item.entry.projectId !== owner.projectId
        || item.profileId !== owner.profileId) { holds.set(key, 'identity-unconfirmed'); return false; }
      if (!options.creationSettled(owner, item.runtime)) { holds.set(key, 'creation-unconfirmed'); return false; }
      const remaining = deadline - performance.now();
      if (checked >= 64 || remaining <= 0) { holds.set(key, 'scan-budget'); return false; }
      checked += 1;
      if (options.recoveredOnly) this.recoveredMemoryAfterKey = key;
      // An observation executor exception is caught by the budget and retains the reservation.
      holds.set(key, 'observation-unconfirmed');
      const use = await this.inspectDeploymentMemoryUse(item.entry, item.profileId, item.runtime, Math.min(5000, remaining));
      if (use !== 'unused') { holds.set(key, use); return false; }
      if (!options.creationSettled(owner, item.runtime)) { holds.set(key, 'creation-unconfirmed'); return false; }
      holds.delete(key);
      return true;
    }, { recoveredOnly: options.recoveredOnly, afterKey: options.recoveredOnly ? this.recoveredMemoryAfterKey : undefined });
    const retainedByReason: Partial<Record<MemoryHoldReason, number>> = {};
    for (const key of result.retained) {
      const reason = holds.get(key) ?? 'active-or-changed';
      retainedByReason[reason] = (retainedByReason[reason] ?? 0) + 1;
    }
    this.lastMemoryScan = { completedAt: new Date().toISOString(), released: result.released.length,
      retained: result.retained.length, retainedByReason };
    return result;
  }

  private async inspectDeploymentMemoryUse(entry: BranchEntry, profileId: string, runtime: import('../types.js').ServiceRuntimeRef,
    timeoutMs = 5000, activationSettled = false): Promise<MemoryHoldReason | 'unused'> {
    const format = '{"id":{{json .Id}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"status":{{json .State.Status}},"project":{{json (index .Config.Labels "cds.project.id")}},"branch":{{json (index .Config.Labels "cds.branch.id")}},"profile":{{json (index .Config.Labels "cds.profile.id")}}}';
    const result = await this.shell.exec(`docker inspect --format ${this.shellQuote(format)} ${this.shellQuote(runtime.containerId || runtime.containerName)}`,
      { timeout: Math.max(1, Math.floor(timeoutMs)), executionLane: 'observation' });
    if (result.exitCode !== 0) {
      const missing = /^(?:error(?::| response from daemon:)\s*)?no such (?:container|object):\s*([^\s]+)$/i.exec(result.stderr.trim());
      return result.exitCode === 1 && ['', '[]'].includes(result.stdout.trim()) && missing?.[1] === (runtime.containerId || runtime.containerName)
        ? 'unused' : 'observation-unconfirmed';
    }
    let value: { id?: string; running?: boolean; restarting?: boolean; status?: string; project?: string; branch?: string; profile?: string };
    try { value = JSON.parse(result.stdout); } catch { return 'observation-unconfirmed'; }
    if (typeof value?.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.id) || (runtime.containerId && value.id !== runtime.containerId)
      || value.project !== (entry.projectId || '_unknown') || value.branch !== entry.id || value.profile !== profileId) return 'identity-unconfirmed';
    if (value.restarting === true) return 'restarting';
    if (value.running === true) return 'running';
    if (value.running !== false || value.restarting !== false) return 'observation-unconfirmed';
    // A restored 'created' container can still have an outstanding start command.
    if (value.status === 'created' && !activationSettled) return 'created';
    return value.status === 'exited' || value.status === 'dead' || value.status === 'created' ? 'unused' : 'observation-unconfirmed';
  }

  /** Private receipts cannot be asserted by an HTTP profile or transferred across daemons. */
  private readonly admittedProfileStorage = new WeakMap<BuildProfile, { planDigest: string; imageId: string; imageReference: string; checkBindMounts: () => void }>();
  private readonly admittedInfraStorage = new WeakMap<InfraService, { planDigest: string; imageId: string; imageReference: string; originalContainerId?: string }>();
  async inspectOwnedRuntime(entry: BranchEntry, profileId: string, runtime: import('../types.js').ServiceRuntimeRef, requireRunning = true): Promise<import('../types.js').ServiceRuntimeRef | null> {
    if (runtime.staticWeb) {
      if (runtime.staticWeb.projectId !== entry.projectId || runtime.staticWeb.branchId !== entry.id || runtime.staticWeb.profileId !== profileId
        || runtime.containerId !== runtime.staticWeb.id) throw new Error('静态预览运行归属不一致');
      const active = this.staticSites?.inspect(runtime.containerId);
      if (requireRunning && !active) return null;
      return { ...runtimeRef(runtime), aliasNetworks: [], connectedNetworks: [], networkName: undefined };
    }
    const format = '{"id":{{json .Id}},"running":{{json .State.Running}},"project":{{json (index .Config.Labels "cds.project.id")}},"branch":{{json (index .Config.Labels "cds.branch.id")}},"profile":{{json (index .Config.Labels "cds.profile.id")}},"networks":{{json .NetworkSettings.Networks}}}';
    const result = await execDeploymentCheck(this.shell, `docker inspect --format ${this.shellQuote(format)} ${this.shellQuote(runtime.containerId || runtime.containerName)}`, { timeout: 5000 });
    if (result.exitCode !== 0) {
      if (/No such (?:container|object)/i.test(combinedOutput(result))) return null;
      throw new Error('旧服务运行身份读取失败，保持旧入口');
    }
    const value = JSON.parse(result.stdout);
    if (requireRunning && value.running === false) return null;
    if (typeof value.running !== 'boolean' || !/^[a-f0-9]{64}$/.test(value.id) || value.branch !== entry.id
      || value.profile !== profileId || value.project !== (entry.projectId || '_unknown')) throw new Error('旧服务运行归属无法确认，保持旧入口');
    const aliases = computeProfileAliases(profileId, this.getProjectMarkers(entry.projectId));
    const networks = Object.entries(value.networks || {}) as Array<[string, { Aliases?: string[] }]>;
    const own = networks.filter(([, settings]) => settings.Aliases?.some(alias => aliases.includes(alias)));
    const main = runtime.networkName && networks.some(([name]) => name === runtime.networkName)
      ? runtime.networkName : own.length === 1 ? own[0][0] : undefined;
    if (!main) throw new Error('旧服务网络关系无法确认，保持旧入口');
    return { ...runtimeRef(runtime), containerId: value.id, networkName: main, aliasNetworks: own.map(([name]) => name), connectedNetworks: networks.map(([name]) => name).filter(name => name !== main) };
  }
  async removeOwnedRuntime(entry: BranchEntry, profileId: string, runtime: import('../types.js').ServiceRuntimeRef,
    context: ContainerRemoveContext = {}): Promise<void> {
    if (runtime.staticWeb) {
      await this.inspectOwnedRuntime(entry, profileId, runtime, false);
      context.assertCurrent?.('before static runtime retirement');
      await context.beforeRemove?.();
      context.assertCurrent?.('after static retirement prerequisite');
      await this.staticWebService().stop(runtime.staticWeb.id);
      context.assertCurrent?.('after static runtime stop');
      await context.beforeRemove?.();
      context.assertCurrent?.('before static runtime artifact discard');
      await this.staticWebService().discard(runtime.staticWeb);
      return;
    }
    const releaseMemory = deploymentPhaseBudget.captureMemoryRelease(runtime.containerName);
    const owned = await this.inspectOwnedRuntime(entry, profileId, runtime, false);
    context.assertCurrent?.('after runtime retirement identity');
    if (!owned) {
      if (!runtime.containerId && runtime.creationIssued) throw new Error('迟到创建身份未确认，保留回收责任');
      releaseMemory();
      return;
    }
    await this.remove(owned.containerId!, context);
    context.assertCurrent?.('after runtime retirement remove');
    const after = await execDeploymentCheck(this.shell, `docker inspect --format ${this.shellQuote('{{.Id}}')} ${this.shellQuote(owned.containerId!)}`, { timeout: 5000 });
    if (after.exitCode === 0 || !/No such (?:container|object):/i.test(combinedOutput(after))) throw new Error('旧运行身份回收未确认，保留责任及容量占用');
    releaseMemory();
  }
  async connectReplacementPeer(
    entry: BranchEntry, profile: BuildProfile, service: ServiceState, network: string,
    assertCurrent?: (step: string) => void,
  ): Promise<void> {
    if (service.staticWeb) return;
    const shell = this.qualifiedShell(assertCurrent);
    assertCurrent?.('before replacement peer network');
    await this.ensureReplacementNetwork(entry, network, assertCurrent);
    const view = await shell.exec(`docker inspect --format ${this.shellQuote('{{json .Config.Labels}}')} ${this.shellQuote(service.containerName)}`);
    if (view.exitCode !== 0) throw new Error('旧服务身份无法确认，入口保持原版本');
    const labels = JSON.parse(view.stdout);
    if (labels?.['cds.branch.id'] !== entry.id || labels?.['cds.profile.id'] !== profile.id
      || labels?.['cds.project.id'] !== (entry.projectId || '_unknown')) throw new Error('旧服务归属不匹配，已拒绝连接新网络');
    const aliases = computeProfileAliases(profile.id, this.getProjectMarkers(entry.projectId))
      .map(alias => `--alias ${this.shellQuote(alias)}`).join(' ');
    // 低网关优先级不改变旧服务现有默认路由；Docker不支持时明确失败并保旧。
    const result = await shell.exec(`docker network connect --gw-priority -1 ${aliases} ${this.shellQuote(network)} ${this.shellQuote(service.containerName)}`);
    if (result.exitCode !== 0 && !/already exists/i.test(combinedOutput(result))) throw new Error('新服务网络准备失败，旧入口保持原版本');
    service.connectedNetworks = [...new Set([...(service.connectedNetworks || []), network])];
    service.aliasNetworks = [...new Set([...(service.aliasNetworks || []), ...(service.networkName ? [service.networkName] : []), network])];
  }

  async isolateReplacementPeer(entry: BranchEntry, service: ServiceState, network: string,
    assertCurrent: (step: string) => void, protectedNetworks: readonly string[] = []): Promise<void> {
    const actual = await this.inspectOwnedRuntime(entry, service.profileId, service);
    assertCurrent('recovery isolation identity');
    if (!actual || actual.containerId !== service.containerId) throw new Error('恢复网络前容器身份已变化');
    const canonical = branchAppNetworkName(entry.id);
    const prefix = `${canonical.slice(0, 27)}-r-`;
    if (!entry.replacementNetworks?.includes(network) || !network.startsWith(prefix)) throw new Error('恢复网络不属于当前分支');
    const shell = this.qualifiedShell(assertCurrent);
    for (const previous of new Set([actual.networkName, ...(actual.connectedNetworks || [])])) {
      if (!previous || previous === network || protectedNetworks.includes(previous)) continue;
      if (previous !== canonical && !(previous.startsWith(prefix) && /^[a-f0-9]{32}$/.test(previous.slice(prefix.length)))) continue;
      if (previous !== canonical) {
        const ownership = await shell.exec(`docker network inspect --format ${this.shellQuote('{{json .Labels}}')} ${this.shellQuote(previous)}`);
        if (ownership.exitCode !== 0) throw new Error('旧分支网络归属读取失败');
        const labels = JSON.parse(ownership.stdout);
        if (labels?.['cds.branch.id'] !== entry.id || labels?.['cds.project.id'] !== (entry.projectId || '_unknown'))
          throw new Error('旧网络属于其他分支，拒绝摘除');
      }
      const result = await shell.exec(`docker network disconnect ${this.shellQuote(previous)} ${this.shellQuote(actual.containerId!)}`);
      if (result.exitCode !== 0) throw new Error('当前容器旧分支网络摘除失败；未发布恢复结果');
    }
    const after = await this.inspectOwnedRuntime(entry, service.profileId, { ...service, networkName: network });
    assertCurrent('recovery isolation verified');
    if (!after || after.networkName !== network || !after.aliasNetworks?.includes(network)) throw new Error('恢复网络未确认');
    Object.assign(service, after);
  }

  private async ensureReplacementNetwork(entry: BranchEntry, network: string, assertCurrent?: (step: string) => void): Promise<void> {
    const prefix = `${branchAppNetworkName(entry.id).slice(0, 27)}-r-`;
    if (!network.startsWith(prefix) || !/^[a-f0-9]{32}$/.test(network.slice(prefix.length))) throw new Error('新服务网络身份不属于本分支');
    const shell = this.qualifiedShell(assertCurrent);
    const inspect = () => shell.exec(`docker network inspect --format ${this.shellQuote('{{json .Labels}}')} ${this.shellQuote(network)}`,
      { timeout: 5000, executionLane: 'observation' });
    let result = await inspect();
    if (result.exitCode !== 0) {
      if (!/not found|No such network/i.test(combinedOutput(result))) throw new Error('新服务网络状态未确认，保持旧入口');
      const labels = ['cds.type=replacement-network', `cds.project.id=${entry.projectId || '_unknown'}`, `cds.branch.id=${entry.id}`]
        .map(label => `--label ${this.shellQuote(label)}`).join(' ');
      const created = await shell.exec(`docker network create ${labels} ${this.shellQuote(network)}`);
      if (created.exitCode !== 0 && !/already exists/i.test(combinedOutput(created))) throw new Error('新服务网络容量或创建失败，保持旧入口；请检查网络容量后重试');
      result = await inspect();
    }
    if (result.exitCode !== 0) throw new Error('新服务网络创建未确认，保持旧入口');
    const labels = JSON.parse(result.stdout);
    if (labels?.['cds.type'] !== 'replacement-network' || labels?.['cds.project.id'] !== (entry.projectId || '_unknown')
      || labels?.['cds.branch.id'] !== entry.id) throw new Error('新服务网络归属不匹配，保持旧入口');
  }

  async stopRuntimeGroup(service: ServiceState, reason?: string, context: Parameters<ContainerService['stop']>[2] = {}): Promise<void> {
    const failures: unknown[] = [];
    const runtimes = serviceRuntimeRefs(service).map(runtime => ({ runtime: runtimeRef(runtime),
      releaseMemory: deploymentPhaseBudget.captureMemoryRelease(runtime.containerName) }));
    for (const { runtime, releaseMemory } of runtimes) {
      try {
        if (runtime.creationIssued && !runtime.containerId) {
          if (!context.branchId || !context.projectId) throw new ContainerStopUnconfirmedError(undefined);
          const owned = await this.inspectOwnedRuntime({ id: context.branchId, projectId: context.projectId } as BranchEntry,
            context.profileId || service.profileId, runtime, false);
          if (!owned) throw new ContainerStopUnconfirmedError(undefined);
          Object.assign(runtime, owned);
        }
        await this.stop(runtime.containerId || runtime.containerName, reason, context, releaseMemory);
      }
      catch (error) { failures.push(error); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new ContainerStopUnconfirmedError(failures.some(error =>
      error instanceof ContainerStopUnconfirmedError && error.running === true) ? true : undefined);
    if (service.servingRuntime) {
      if (service.servingRuntime.containerName !== service.containerName) {
        const failed = runtimeRef(service);
        Object.assign(service, runtimeRef(service.servingRuntime));
        service.retainedRuntimes = [...(service.retainedRuntimes || []), failed];
      }
      service.servingRuntime = undefined;
    }
  }

  async removeRuntimeGroup(service: ServiceState, context: ContainerRemoveContext = {}): Promise<void> {
    for (const runtime of serviceRuntimeRefs(service)) {
      if (runtime.containerId || runtime.creationIssued) await this.removeOwnedRuntime({ id: context.branchId!, projectId: context.projectId || undefined } as BranchEntry,
        context.profileId || service.profileId, runtime, context);
      else await this.remove(runtime.containerName, context);
    }
  }

  constructor(
    private readonly shell: IShellExecutor,
    private readonly config: CdsConfig,
    /**
     * 可选的项目网络解析器。Week 4.9 多项目网络隔离：传入后,容器会跑在
     * `project.dockerNetwork`（默认 `cds-proj-<id>`）上,跨项目隔离。
     * 缺省（不传）则全部跑在 `config.dockerNetwork` 上,等同 pre-P4 共享网络。
     *
     * 历史调用方迁移：所有线上代码（index.ts / executor / branches）应注入
     * StateService 适配器（见 index.ts new ContainerService(...)）。测试可省略
     * 这个参数走兜底分支。
     */
    private readonly networkResolver?: ProjectNetworkResolver,
    private readonly serverEventLogStore?: ServerEventLogSink | null,
    private readonly startupStreams?: ObservationStreamExecutor,
    private readonly logStreams?: ContainerLogStreamHub,
    // Trusted dependency injection for native FS fixtures; production always uses real synchronous FS.
    private readonly bindMountInspector: BindMountInspector = nativeBindMountInspector,
  ) {}

  private get registryCredentials() {
    return this.config.repoRoot ? registryStore(this.config.repoRoot, this.serverEventLogStore) : undefined;
  }

  inspectDeploymentArtifacts(profiles: readonly BuildProfile[], targetCommitSha: string, assertCurrent: () => void, options: ArtifactInspectionOptions = {}) {
    // 等待产物的核验自带总预算和周期重试，超时按「继续等」处理；启动阶段的核验没有，才在这里重查。
    return inspectDeploymentArtifacts(this.qualifiedShell(assertCurrent, !options.remainingMs), profiles, targetCommitSha, assertCurrent,
      { ...options, registryStore: this.registryCredentials });
  }

  /**
   * infra 端口的绑定地址。适配器给不出时退到 process.env 的同一份判定——
   * 两条路径都走 infra-publish.ts，不存在「适配器一套、兜底另一套」的分裂。
   */
  private infraPublishHosts(): string[] {
    const fromResolver = this.networkResolver?.getInfraPublishHosts?.();
    if (fromResolver && fromResolver.length > 0) return fromResolver;
    return resolveInfraPublishHosts();
  }

  private recordContainerEvent(record: {
    severity: ServerEventSeverity;
    source: string;
    action: string;
    message?: string;
    projectId?: string | null;
    branchId?: string | null;
    profileId?: string | null;
    serviceId?: string | null;
    requestId?: string | null;
    operationId?: string | null;
    containerName?: string | null;
    status?: string | null;
    exitCode?: number | null;
    oomKilled?: boolean | null;
    inspect?: Record<string, unknown>;
    logs?: ServerEventRecord['logs'];
    command?: { name?: string; exitCode?: number; stdoutPreview?: string; stderrPreview?: string };
    error?: { code?: string; message?: string };
    details?: Record<string, unknown>;
  }): void {
    this.serverEventLogStore?.record({
      category: 'container',
      ...record,
    });
  }

  private async captureContainerDiagnostics(containerName: string, tailLines = 200): Promise<{
    inspect?: Record<string, unknown>;
    logs?: ServerEventRecord['logs'];
    error?: { message: string };
  }> {
    try { return await collectContainerDiagnostics(this.shell, containerName, tailLines); }
    catch (error) {
      // 诊断只是附带证据：查不到就如实写明，不能拦住回收，也不能盖掉原来的失败原因。
      if (isObservationUnknown(error)) return { error: { message: `容器诊断没有查到：${error.message}` } };
      throw error;
    }
  }

  private noteLifecycleIntent(
    containerName: string,
    kind: ContainerLifecycleIntentKind,
    reason: string,
    context: ContainerRemoveContext = {},
  ) {
    return recordContainerLifecycleIntent({ containerName, kind, reason, ...context });
  }

  private qualifiedShell(assertCurrent?: (step: string) => void, recheckObservations = true): IShellExecutor {
    const exec: IShellExecutor['exec'] = (command, options) => {
      const qualified = assertCurrent ? {
        ...options, beforeStart: () => { options?.beforeStart?.(); assertCurrent('执行槽就绪，重新检查部署资格'); },
      } : options;
      return recheckObservations && options?.executionLane === 'observation'
        ? execDeploymentCheck(this.shell, command, qualified!, assertCurrent) : this.shell.exec(command, qualified);
    };
    return { exec };
  }

  private async cleanupTemporaryContainer(containerName: string, entry: BranchEntry, profileId: string): Promise<void> {
    let exitCode: number | string | undefined;
    let code: string | undefined;
    try {
      const result = await this.shell.exec(`docker rm -f ${this.shellQuote(containerName)}`, {
        executionPurpose: 'temporary-cleanup', timeout: 30_000,
      });
      if (result.exitCode === 0) return;
      exitCode = result.exitCode;
    } catch (error) { code = (error as { code?: string })?.code; }
    // 迁移可能已经提交，不能为回收失败重跑业务；保留明确未确认事实，资源对账按实际容器计数。
    this.recordContainerEvent({ severity: 'warn', source: 'cds-container-service',
      action: 'container.temporary.cleanup.unconfirmed', message: '临时容器回收尚未确认，请核对实际容器和资源。',
      projectId: entry.projectId, branchId: entry.id, profileId, containerName,
      details: { exitCode, code, cleanupConfirmed: false },
    });
  }

  private async buildManagedArtifact(
    entry: BranchEntry,
    profile: BuildProfile,
    service: ServiceState,
    sourceCommitSha: string,
    network: string,
    customEnv?: Record<string, string>,
    onOutput?: (chunk: string) => void,
    assertCurrent?: (step: string) => void,
  ): Promise<BuildProfile> {
    const shell = this.qualifiedShell(assertCurrent);
    const contract = profile.managedBuild;
    if (!contract) return profile;
    if (!/^[0-9a-f]{40}$/i.test(sourceCommitSha)) throw new Error('受管源码目标尚未确认，请准备完整源码提交后重试');
    const artifactImage = contract.artifactImage.trim();
    const resolvedEnv = this.resolveProfileRuntimeEnv(
      { ...entry, pinnedCommit: undefined, githubCommitSha: sourceCommitSha, ciTargetSha: undefined }, profile, customEnv,
    );
    // 派发时间为平台生成元信息；普通再次部署不能因此让同源码/配置重新编译。
    // 其他实际配置及已展开的用户模板仍参与指纹。
    const contractEnv = { ...resolvedEnv }; delete contractEnv.CDS_BUILD_TIME;
    const contractHash = computeDeploymentConfigHash([profile], contractEnv);
    const artifactProfile = (image: string): BuildProfile => ({ ...profile, dockerImage: image,
      command: contract.startCommand, prebuiltImage: true, localArtifact: true, managedBuild: undefined,
      fallbackImage: undefined, sourceFallbackProfile: undefined });
    const verifyArtifact = async (image: string): Promise<BuildProfile | undefined> => {
      const candidate = artifactProfile(image);
      const admitted = await this.inspectDeploymentArtifacts([candidate], sourceCommitSha,
        () => assertCurrent?.(`managed artifact identity ${profile.id}`), { projectId: entry.projectId, inspectLocalArtifacts: true });
      if (admitted.state !== 'ready') {
        if (admitted.reason === 'revision-mismatch' || admitted.reason === 'platform-mismatch') return undefined;
        throw new Error('本地产物的实际身份或平台无法确认，请检查执行器后重试');
      }
      const fixed = admitted.artifacts[0].image;
      const labels = await shell.exec(`docker image inspect ${this.shellQuote(fixed)} --format '{{json .Config.Labels}}'`, { timeout: 30_000 });
      assertCurrent?.(`managed artifact contract ${profile.id}`);
      if (labels.exitCode !== 0) throw new Error('本地产物配置身份无法读取，请检查执行器后重试');
      let metadata: Record<string, string>; try { metadata = JSON.parse(labels.stdout); } catch { throw new Error('本地产物配置身份无法确认'); }
      if (metadata?.['cds.managed.contract'] !== contractHash) return undefined;
      return artifactProfile(fixed);
    };
    const inspect = await shell.exec(`docker image inspect ${this.shellQuote(artifactImage)}`, { timeout: 30_000 });
    if (inspect.exitCode === 0) {
      const verified = await verifyArtifact(artifactImage);
      if (verified) { onOutput?.('── 本地产物提交、平台与配置已核验，直接复用固定内容 ──\n'); return verified; }
      onOutput?.('── 旧本地产物与目标或配置不一致，按已选择的源码模式重新构建 ──\n');
    }

    const checkManagedSource = this.bindMountInspector(profileStoragePlan(entry, {...profile, prebuiltImage:false, managedBuild:undefined, cacheMounts:[]}, this.config));
    checkManagedSource();
    const actualSource = await shell.exec('git rev-parse HEAD', {cwd:entry.worktreePath,timeout:3000});
    if (actualSource.exitCode !== 0 || actualSource.stdout.trim().toLowerCase() !== sourceCommitSha.toLowerCase()) throw new UnsafeDeploymentStorageError(profile.id, 'storage-source-identity-mismatch');
    const sourcePath = path.resolve(entry.worktreePath, profile.workDir || '.');
    if (!fs.existsSync(sourcePath)) throw new Error(`managed 构建目录不存在: ${sourcePath}`);
    // Builders have an independent writable layer and no data/source bind. An image VOLUME
    // would silently put copied source in an anonymous volume, so freeze and reject it first.
    const builderName = `${service.containerName}-managed-build-${randomBytes(6).toString('hex')}`;
    // The temporary writable layer is a different resource from the eventual
    // app: it must never borrow its retained volumes or shrink its denominator.
    const builderPlan = profileStoragePlan(entry, {...profile, id:builderName, prebuiltImage:true, managedBuild:undefined, cacheMounts:[]}, this.config);
    const builderImage = await resolveStorageImage(shell, profile.dockerImage, builderPlan, true, this.registryCredentials);
    const envFilePath = this.writeEnvFile(resolvedEnv);
    const buildCommand = [contract.installCommand, contract.buildCommand].filter(Boolean).join(' && ') || 'true';
    onOutput?.(`── managed 构建: ${contract.stack}，产物 ${artifactImage} ──\n`);
    let createdId: string | undefined;
    const cache = configuredImageCacheGovernance();
    let cachePin: { token: string } | undefined;
    let committed = false;
    try {
      cachePin = cache ? await cache.prepare(artifactImage, () => assertCurrent?.(`managed image budget ${profile.id}`), false, true) : undefined;
      assertCurrent?.(`managed build before create ${profile.id}`);
      const create = await shell.exec([
        'docker create',
        ...DOCKER_LOG_LIMIT_FLAGS,
        `--name ${this.shellQuote(builderName)}`,
        `--network ${this.shellQuote(network)}`,
        // managed 构建是本机最吃 CPU 的一段（装依赖 + 打包），必须和其它托管
        // 负载一样挂低权重 slice，否则构建期间照旧和控制面同权抢 CPU（Codex 三轮 P2）。
        ...workloadCgroupFlags(),
        '--entrypoint=""',
        '-w /app',
        `--env-file ${this.shellQuote(envFilePath)}`,
        this.shellQuote(builderImage),
        `sh -c ${this.shellQuote('tail -f /dev/null')}`,
      ].join(' '));
      if (create.exitCode !== 0) throw new Error(`managed 构建容器创建失败:\n${combinedOutput(create)}`);
      createdId = create.stdout.trim();
      if (!/^[a-f0-9]{64}$/.test(createdId)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-container-identity-unknown');
      await this.inspectCreatedStorageContainer(shell, createdId, builderName, builderImage, builderPlan);
      const copy = await guardBindMountShell(shell, checkManagedSource).exec(`docker cp ${this.shellQuote(`${sourcePath}/.`)} ${this.shellQuote(`${createdId}:/app`)}`);
      if (copy.exitCode !== 0) throw new Error(`managed 源码复制失败:\n${combinedOutput(copy)}`);
      const start = await shell.exec(`docker start ${this.shellQuote(createdId!)}`);
      if (start.exitCode !== 0) throw new Error(`managed 构建容器启动失败:\n${combinedOutput(start)}`);
      assertCurrent?.(`managed build before exec ${profile.id}`);
      onOutput?.(`── managed build 命令: ${buildCommand} ──\n`);
      const build = await shell.exec(`docker exec ${this.shellQuote(createdId!)} sh -c ${this.shellQuote(buildCommand)}`);
      if (build.stdout) onOutput?.(`${build.stdout}\n`);
      if (build.exitCode !== 0) throw new Error(`managed 构建失败:\n${combinedOutput(build)}`);
      const commit = await shell.exec(`docker commit --change ${this.shellQuote(`LABEL org.opencontainers.image.revision=${sourceCommitSha.toLowerCase()}`)} --change ${this.shellQuote(`LABEL cds.managed.contract=${contractHash}`)} ${this.shellQuote(createdId!)} ${this.shellQuote(artifactImage)}`);
      if (commit.exitCode !== 0) throw new Error(`managed 产物固化失败:\n${combinedOutput(commit)}`);
      committed = true;
      if (cachePin) await cache!.confirm(cachePin.token, () => assertCurrent?.(`managed image identity ${profile.id}`));
      const fixed = commit.stdout.trim();
      if (!/^sha256:[0-9a-f]{64}$/i.test(fixed)) throw new Error('受管构建未返回可确认的镜像内容身份');
      const verified = await verifyArtifact(fixed);
      if (!verified) throw new Error('新构建产物与实际源码或配置不一致，未运行该产物');
      onOutput?.('── 受管产物提交、平台和配置已确认，使用固定内容运行 ──\n');
      return verified;
    } finally {
      if (cachePin && !committed) await cache!.abort(cachePin.token, () => {}).catch(() => undefined);
      try { if (createdId) await this.cleanupTemporaryContainer(createdId, entry, profile.id); }
      finally { try { fs.unlinkSync(envFilePath); } catch { /* best-effort */ } }
    }
  }

  /**
   * 解析特定项目的 docker network 名称。Week 4.9 多项目网络隔离：
   *   1. 调用方传 projectId 且 networkResolver 已注入 → 优先用 project.dockerNetwork
   *   2. project.dockerNetwork 字段为空（老项目） → 兜底用 config.dockerNetwork
   *   3. 没传 projectId → 兜底用 config.dockerNetwork
   *
   * 三个兜底点合在一处,确保任何调用路径都不会拿到空字符串导致 docker run 报错。
   */
  private getNetworkForProject(projectId?: string | null): string {
    if (!projectId || !this.networkResolver) return this.config.dockerNetwork;
    return this.networkResolver.getDockerNetwork(projectId) || this.config.dockerNetwork;
  }

  /**
   * Bug D-residual followup(2026-05-10):为 computeProfileAliases 收集"项目
   * 标识候选"——同时返回 projectId(随机后缀)和 slug(可读名)。短别名启发式
   * 命中任一即可,不会因为 profile.id 用 slug 而 projectId 用 id 而漏判。
   */
  private getProjectMarkers(projectId?: string | null): string[] {
    if (!projectId) return [];
    const markers: string[] = [projectId];
    const slug = this.networkResolver?.getProjectSlug?.(projectId);
    if (slug && slug !== projectId) markers.push(slug);
    return markers;
  }

  /**
   * Write env vars to a temp file and return its path.
   * Uses --env-file instead of -e to avoid shell escaping issues
   * with special characters (@, #, !, etc.) in values.
   */
  private writeEnvFile(mergedEnv: Record<string, string>): string {
    const envFilePath = path.join(os.tmpdir(), `cds-env-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const lines = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
    fs.writeFileSync(envFilePath, lines.join('\n'), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    return envFilePath;
  }

  private removeEnvFile(envFilePath: string): void {
    try { fs.unlinkSync(envFilePath); } catch { /* ok */ }
  }

  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * 波2 重构:方法体抽为 env-provenance.ts 的纯函数(带逐 key 溯源),这里退化为
   * 「单层包装 + 只取 .env」。**部署行为与旧实现逐字节一致**——步骤顺序/条件/
   * 异常消息全部由纯函数保留,container.test.ts 既有断言即回归护栏。
   * JWT 兜底语义不变:只允许项目 scope 自己提供 Jwt__Secret(兼容旧 compose 的
   * JWT_SECRET 也必须来自项目 env),Jwt__Issuer 缺省用 CDS config 值。
   */
  private resolveProfileRuntimeEnv(
    entry: BranchEntry,
    profile: BuildProfile,
    customEnv?: Record<string, string>,
  ): Record<string, string> {
    return resolveProfileRuntimeEnvWithProvenance(
      entry,
      profile,
      customEnv ? [{ source: 'project', env: customEnv }] : [],
      profile.env ? [{ source: 'profile', env: profile.env }] : [],
      {
        jwtIssuer: this.config.jwt.issuer,
        // BULLMQ_PREFIX 分支前缀兜底的系统级逃生阀（对齐 branch-network 的逃生阀风格）。
        // 纯函数不读 process.env，由这里读取后传入；effective-env 检查器端点同值传入，
        // 保证「检查器看到的」=「部署实际注入的」。
        injectBullmqPrefix: process.env.CDS_BULLMQ_PREFIX_INJECTION !== '0',
        // 已发布入口表（2026-07-29）：让容器里的应用不必自己按 hostname 推算兄弟服务的
        // 公网地址（根 CLAUDE.md 规则 #11）。算这张表要 StateService,容器层不依赖它,
        // 故经适配器注入；适配器未实现则整张表缺席，应用据此显示「未发布该入口」。
        publishedEntrypoints: this.networkResolver?.getPublishedEntrypointsEnv?.(entry, profile.id),
        resolveCdsRef: this.networkResolver?.resolveCdsRef
          ? (raw) => this.networkResolver!.resolveCdsRef!(entry, raw)
          : undefined,
      },
    ).env;
  }

  private async inspectAcceptedStorage(shell: IShellExecutor, plan: DeploymentStoragePlan): Promise<void> {
    this.bindMountInspector(plan)();
    const before = structuredClone(this.networkResolver?.storageBirthRequirements?.(plan) || {});
    await inspectStoragePlan(shell, plan, false, before);
    const after = this.networkResolver?.storageBirthRequirements?.(plan) || {};
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new UnsafeDeploymentStorageError('plan', 'storage-birth-unconfirmed');
  }

  /** Only the immutable container created by this invocation may start with the accepted mounts. */
  private async inspectCreatedStorageContainer(shell: IShellExecutor, id: string, name: string, imageId: string, plan: DeploymentStoragePlan, expectedStatus: 'created'|'exited'|'running' = 'created'): Promise<void> {
    renderStoragePlan(plan);
    const result = await shell.exec(`docker inspect --format '[{{json .Id}},{{json .Name}},{{json .Image}},{{json .State.Pid}},{{json .State.Status}},{{json .Mounts}},{{json (index .HostConfig "Tmpfs")}}]' ${this.shellQuote(id)}`, {executionLane: 'observation'});
    if (result.exitCode !== 0) throw new UnsafeDeploymentStorageError(name, 'storage-created-container-unknown');
    let fields: any[];
    try { fields = JSON.parse(result.stdout); if (!Array.isArray(fields)) throw new Error(); }
    catch { throw new UnsafeDeploymentStorageError(name, 'storage-created-container-unknown'); }
    const [actualId, actualName, image, pid, status, mounts, tmpfs] = fields;
    if (fields.length !== 7 || actualId !== id || actualName !== '/' + name || image !== imageId || !Number.isSafeInteger(pid) || (expectedStatus==='running' ? pid<=0 : pid!==0) || status !== expectedStatus
      || !Array.isArray(mounts) || (tmpfs != null && (typeof tmpfs !== 'object' || Array.isArray(tmpfs)))
      || (plan.mounts.some(m => m.kind === 'tmpfs') ? Object.keys(tmpfs || {}).length !== 1 || !Object.hasOwn(tmpfs || {}, '/tmp') || tmpfs['/tmp'] !== '' : Object.keys(tmpfs || {}).length !== 0)) {
      throw new UnsafeDeploymentStorageError(name, 'storage-created-container-mismatch');
    }
    const expected = plan.mounts.filter(m => m.kind !== 'tmpfs');
    const actual = mounts.filter((m: any) => m?.Type !== 'tmpfs');
    if (actual.length !== expected.length || mounts.some((m: any) => m?.Type === 'tmpfs' && (!plan.mounts.some(e => e.kind === 'tmpfs' && e.target === m.Destination) || m.RW !== true))
      || expected.some(m => !actual.some((v: any) => v?.Type === m.kind && v.Destination === m.target && v.RW === !m.readOnly
        && (m.kind === 'volume' ? v.Name === m.source : v.Source === m.source)))) {
      throw new UnsafeDeploymentStorageError(name, 'storage-created-mount-mismatch');
    }
    await this.inspectAcceptedStorage(shell, plan);
  }

  private async buildProfileVolumeFlags(
    entry: BranchEntry,
    profile: BuildProfile,
    command: string,
    onOutput?: (chunk: string) => void,
    acceptedPlan?: DeploymentStoragePlan,
  ): Promise<{ containerWorkDir: string; volumeFlags: string[]; isNodeContainer: boolean; skipSrcMount: boolean; runtimeStoragePlan: DeploymentStoragePlan }> {
    const containerWorkDir = profile.containerWorkDir || '/app';
    const skipSrcMount = profile.prebuiltImage === true;
    const isNodeContainer = /\bnode:/.test(profile.dockerImage);
    let plan = acceptedPlan || profileStoragePlan(entry, profile, this.config);
    if (skipSrcMount) onOutput?.('── 预构建镜像模式: 跳过 source mount ──\n');
    // No implicit node_modules volume: writable runtime mounts need explicit ownership.

    const ffmpegPaths = ['/opt/ffmpeg-static/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
    const ffprobePaths = ['/opt/ffmpeg-static/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe'];
    const findResult = await execDeploymentCheck(this.shell,
      `for p in ${ffmpegPaths.join(' ')}; do [ -f "$p" ] && echo "$p" && break; done`,
      { timeout: 5000, executionLane: 'observation' }
    );
    const ffmpegPath = findResult.stdout?.trim();
    if (ffmpegPath) {
      plan = withReadOnlyTools(plan, [{source: ffmpegPath, target: '/usr/local/bin/ffmpeg'}]);
      const findProbe = await execDeploymentCheck(this.shell,
        `for p in ${ffprobePaths.join(' ')}; do [ -f "$p" ] && echo "$p" && break; done`,
        { timeout: 5000, executionLane: 'observation' }
      );
      const ffprobePath = findProbe.stdout?.trim();
      if (ffprobePath) {
        plan = withReadOnlyTools(plan, [{source: ffprobePath, target: '/usr/local/bin/ffprobe'}]);
      }
    }

    const runtimeStoragePlan = withWritableSourceLayer(plan.mounts.some(m => m.kind === 'tmpfs') ? plan : withRuntimeTmpfs(plan));
    return { containerWorkDir, volumeFlags: renderStoragePlan(runtimeStoragePlan), isNodeContainer, skipSrcMount, runtimeStoragePlan };
  }

  private buildEntrypointFlags(profile: BuildProfile, onOutput?: (chunk: string) => void): string[] {
    const entrypointFlags: string[] = [];
    if (profile.entrypoint !== undefined) {
      const ep = profile.entrypoint;
      if (ep === '') {
        entrypointFlags.push(`--entrypoint=""`);
        onOutput?.(`── entrypoint 覆盖: (清空 image ENTRYPOINT) ──\n`);
      } else if (/\s/.test(ep)) {
        onOutput?.(
          `── [警告] cds.entrypoint="${ep}" 含空格无效:Docker --entrypoint 只接收单个可执行文件名 ──\n` +
          `── [警告] 如需 sh -c 包装行为,改用 cds.entrypoint: "" 清空 image ENTRYPOINT ` +
          `(CDS 已默认 sh -c 包装 command) ──\n` +
          `── [警告] 本次跳过 entrypoint 覆盖,沿用 image 自带 ENTRYPOINT ──\n`
        );
      } else {
        entrypointFlags.push(`--entrypoint ${JSON.stringify(ep)}`);
        onOutput?.(`── entrypoint 覆盖: ${ep} ──\n`);
      }
    }
    return entrypointFlags;
  }

  /**
   * Remove stale CDS app containers for the same branch/profile before a new
   * docker run attaches service aliases. Docker DNS keeps every container that
   * still has a matching network alias, so a leftover endpoint can make
   * `getent hosts <service-alias>` alternate between old and new containers.
   *
   * Scope is intentionally narrow: same branchId + same profileId, excluding
   * the container name we are about to recreate. Other branches may legitimately
   * run the same profile id on the same project network.
   */
  private async pruneStaleAppContainersForProfile(
    entry: BranchEntry,
    profile: BuildProfile,
    service: ServiceState,
    network: string,
    aliases: string[],
    onOutput?: (chunk: string) => void,
    context: Pick<ContainerRemoveContext, 'requestId' | 'operationId' | 'actor' | 'trigger'> & { assertCurrent?: (step: string) => void; preserveContainerNames?: readonly string[] } = {},
  ): Promise<void> {
    const shell = this.qualifiedShell(context.assertCurrent);
    if (aliases.length === 0) return;
    const removed = new Set<string>();
    const isSameServiceFallbackName = (name: string): boolean =>
      name === service.containerName || name.startsWith(`${service.containerName}-`);
    const removeStale = async (name: string, staleAliases: string[], source: string, id?: string): Promise<void> => {
      const cleanName = name.replace(/^\/+/, '');
      const target = id || cleanName;
      if (cleanName === service.containerName || context.preserveContainerNames?.includes(cleanName) || removed.has(target)) return;
      onOutput?.(`── 清理同 alias 的旧 endpoint(${source}): ${cleanName} (${staleAliases.join(', ')}) ──\n`);
      const reason = `清理同 alias 的旧 endpoint(${source})`;
      this.noteLifecycleIntent(cleanName, 'cds-stale-cleanup', reason, {
        projectId: entry.projectId,
        branchId: entry.id,
        profileId: profile.id,
        requestId: context.requestId ?? null,
        operationId: context.operationId ?? null,
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
        operation: 'deploy-stale-alias-cleanup',
        source: 'container.pruneStaleAppContainersForProfile',
      });
      const rm = await shell.exec(`docker rm -f ${this.shellQuote(target)}`);
      this.recordContainerEvent({
        severity: rm.exitCode === 0 ? 'warn' : 'error',
        source: 'cds-container-service',
        action: 'app.stale-alias-rm',
        message: `stale alias cleanup for ${cleanName}`,
        projectId: entry.projectId,
        branchId: entry.id,
        profileId: profile.id,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName: cleanName,
        command: {
          name: 'docker rm -f',
          exitCode: rm.exitCode,
          stdoutPreview: rm.stdout,
          stderrPreview: rm.stderr,
        },
        details: {
          reason,
          staleAliases,
          target,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
        },
      });
      if (rm.exitCode !== 0) {
        await shell.exec(
          `docker network disconnect -f ${this.shellQuote(network)} ${this.shellQuote(target)}`,
        );
      }
      removed.add(target);
    };

    const list = await shell.exec(
      `docker ps -a --filter "label=cds.managed=true" --filter "label=cds.type=app" ` +
      `--filter ${this.shellQuote(`label=cds.branch.id=${entry.id}`)} ` +
      `--filter ${this.shellQuote(`label=cds.profile.id=${profile.id}`)} --format "{{.Names}}"`,
    );
    const aliasSet = new Set(aliases);

    if (list.exitCode === 0 && list.stdout.trim()) {
      const format = [
        '{{index .Config.Labels "cds.branch.id"}}',
        '{{index .Config.Labels "cds.profile.id"}}',
        `{{with index .NetworkSettings.Networks ${JSON.stringify(network)}}}{{json .Aliases}}{{else}}[]{{end}}`,
      ].join('|');

      for (const name of list.stdout.trim().split('\n').map((line) => line.trim()).filter(Boolean)) {
        if (name === service.containerName || context.preserveContainerNames?.includes(name)) continue;
        const inspect = await shell.exec(
          `docker inspect --format=${this.shellQuote(format)} ${this.shellQuote(name)}`,
        );
        if (inspect.exitCode !== 0) continue;
        const [branchId = '', profileId = '', aliasesJson = '[]'] = inspect.stdout.trim().split('|');
        if (branchId !== entry.id || profileId !== profile.id) continue;

        let staleAliases: string[] = [];
        try {
          const parsed = JSON.parse(aliasesJson);
          if (Array.isArray(parsed)) staleAliases = parsed.filter((item): item is string => typeof item === 'string');
        } catch {
          staleAliases = [];
        }
        if (!staleAliases.some((item) => aliasSet.has(item))) continue;

        await removeStale(name, staleAliases, 'labels');
      }
    }

    // An unlabeled candidate must have this literal service prefix. Let Docker narrow
    // the shared-network inventory before inspecting the remaining IDs and aliases.
    const serviceNamePattern = service.containerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const networkContainers = await shell.exec(
      `docker ps -aq --filter ${this.shellQuote(`network=${network}`)} --filter ${this.shellQuote(`name=^/${serviceNamePattern}-`)}`,
    );
    if (networkContainers.exitCode === 0 && networkContainers.stdout.trim()) {
      const format = [
        '{{.Id}}',
        '{{.Name}}',
        `{{with index .NetworkSettings.Networks ${JSON.stringify(network)}}}{{json .Aliases}}{{else}}[]{{end}}`,
      ].join('|');
      for (const id of networkContainers.stdout.trim().split('\n').map((line) => line.trim()).filter(Boolean)) {
        const inspect = await shell.exec(
          `docker inspect --format=${this.shellQuote(format)} ${this.shellQuote(id)}`,
        );
        if (inspect.exitCode !== 0) continue;
        const [containerId = id, name = '', aliasesJson = '[]'] = inspect.stdout.trim().split('|');
        const cleanName = name.replace(/^\/+/, '');
        if (!cleanName || cleanName === service.containerName || removed.has(containerId)) continue;
        if (!isSameServiceFallbackName(cleanName)) continue;
        let staleAliases: string[] = [];
        try {
          const parsed = JSON.parse(aliasesJson);
          if (Array.isArray(parsed)) staleAliases = parsed.filter((item): item is string => typeof item === 'string');
        } catch {
          staleAliases = [];
        }
        if (!staleAliases.some((item) => aliasSet.has(item))) continue;

        await removeStale(cleanName, staleAliases, 'network-containers', containerId);
      }
    }

    // Older CDS-created containers may not have cds.* labels. Docker DNS is
    // driven by network endpoints, and a service alias cannot be shared on the
    // same project network without round-robin responses. Inspect the network
    // as a second line of defense and keep this profile's aliases unique.
    const networkInspect = await shell.exec(
      `docker network inspect --format='{{json .Containers}}' ${this.shellQuote(network)}`,
    );
    if (networkInspect.exitCode !== 0 || !networkInspect.stdout.trim()) return;

    let containers: Record<string, { Name?: string; Aliases?: unknown }> = {};
    try {
      const parsed = JSON.parse(networkInspect.stdout.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        containers = parsed as Record<string, { Name?: string; Aliases?: unknown }>;
      }
    } catch {
      return;
    }

    for (const endpoint of Object.values(containers)) {
      const name = typeof endpoint.Name === 'string' ? endpoint.Name : '';
      const cleanName = name.replace(/^\/+/, '');
      if (!cleanName || cleanName === service.containerName || removed.has(cleanName)) continue;
      if (!isSameServiceFallbackName(cleanName)) continue;
      const staleAliases = Array.isArray(endpoint.Aliases)
        ? endpoint.Aliases.filter((item): item is string => typeof item === 'string')
        : [];
      if (!staleAliases.some((item) => aliasSet.has(item))) continue;

      await removeStale(cleanName, staleAliases, 'network');
    }
  }

  /**
   * Run a branch service from source using a build profile.
   * Mounts the worktree + shared cache volumes into a Docker container.
   * Uses profile.command to run everything in one persistent container.
   */
  /** Freeze every declaration before temporary builds; no database or serving runtime is changed. */
  async preflightDeploymentStorage(entry: BranchEntry, inputs: readonly BuildProfile[], context: {
    assertCurrent?: (step: string) => void; sourceCommitSha?: string; customEnv?: Record<string,string>;
    operationId?: string; signal?: AbortSignal; onOutput?: (profileId:string, chunk:string) => void;
  } = {}): Promise<BuildProfile[]> {
    context = {...context, customEnv: context.customEnv ? {...context.customEnv} : undefined};
    entry = {...entry};
    const profiles = inputs.map(input => {
      const initial = structuredClone(input), prior = this.admittedProfileStorage.get(input);
      const copy = this.networkResolver?.resolveProfileStorage?.(entry,initial) || initial;
      if (prior) this.admittedProfileStorage.set(copy, prior);
      assertProfileStorageBoundary(copy, entry.worktreePath);
      this.bindMountInspector(withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(entry, copy, this.config))))();
      return copy;
    });
    const accepted: BuildProfile[] = [];
    if (this.networkResolver?.isGithubExpressLocked?.(entry.projectId) && !profiles.every(validExpressRuntime)) throw new GithubExpressError();
    for (let profile of profiles) {
      if (profile.managedBuild) {
        if (!context.sourceCommitSha || !/^[a-f0-9]{40}$/.test(context.sourceCommitSha)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-runtime-artifact-required');
        const cancelled = new AbortController();
        const abort = () => cancelled.abort();
        context.signal?.addEventListener('abort', abort, {once:true});
        if (context.signal?.aborted) abort();
        const isCancelled = () => {try {context.assertCurrent?.('managed artifact admission');return false} catch {abort();return true}};
        const timer = context.assertCurrent ? setInterval(isCancelled,1000) : undefined;
        timer?.unref();
        let slot: Awaited<ReturnType<typeof acquireBuildSlot>> | undefined;
        try {
          slot = await acquireBuildSlot({holder:{projectId:entry.projectId,branchId:entry.id,profileId:profile.id,operationId:context.operationId,label:profile.name},
            signal:cancelled.signal,isCancelled,
            onQueued: info => context.onOutput?.(profile.id,`源码产物按项目轮转等待构建槽：另有 ${info.ahead} 个等待，正在构建 ${info.active}/${info.max}\n`)});
          context.assertCurrent?.('before managed storage artifact');
          if (cancelled.signal.aborted) throw new Error('managed artifact cancelled');
          const network = this.getNetworkForProject(entry.projectId);
          await this.ensureNetwork(network);
          profile = await this.buildManagedArtifact(entry, profile,
            {profileId:profile.id,containerName:`cds-${entry.id}-${profile.id}`,hostPort:0,status:'building'},
            context.sourceCommitSha,network,context.customEnv,chunk=>context.onOutput?.(profile.id,chunk),step=>{
              if(cancelled.signal.aborted)throw new Error('managed artifact cancelled');
              context.assertCurrent?.(step);
            });
        } finally {
          slot?.release();if(timer)clearInterval(timer);
          context.signal?.removeEventListener('abort',abort);
        }
      }
      accepted.push(await this.preflightProfileStorage(entry,profile,{assertCurrent:context.assertCurrent}));
    }
    return accepted;
  }

  /** Read-only local-daemon preflight; callers must admit a complete graph before any business action. */
  async preflightProfileStorage(entry: Pick<BranchEntry, 'id' | 'projectId' | 'worktreePath'>, input: BuildProfile,
    context: {assertCurrent?: (step: string) => void} = {}): Promise<BuildProfile> {
    const prior = this.admittedProfileStorage.get(input);
    const initial = structuredClone(input), acceptedEntry = {...entry};
    const profile = this.networkResolver?.resolveProfileStorage?.(acceptedEntry,initial) || initial;
    if (this.networkResolver?.isGithubExpressLocked?.(acceptedEntry.projectId)) {
      if (!validExpressRuntime(profile)) throw new GithubExpressError();
      delete profile.sourceFallbackProfile;
    }
    const shell = this.qualifiedShell(context.assertCurrent);
    assertProfileStorageBoundary(profile, acceptedEntry.worktreePath);
    if (profile.managedBuild) throw new UnsafeDeploymentStorageError(profile.id, 'storage-runtime-artifact-required');
    // Artifact selection is owned by the existing admission path, never by storage preflight.
    if (profile.prebuiltImage && !profile.localArtifact) throw new UnsafeDeploymentStorageError(profile.id, 'storage-image-not-admitted');
    const plan = withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(acceptedEntry, profile, this.config)));
    prior?.checkBindMounts();
    const checkBindMounts = this.bindMountInspector(plan);
    await this.inspectAcceptedStorage(shell, plan);
    if (prior && (prior.planDigest !== plan.digest || prior.imageReference !== profile.dockerImage)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-admission-changed');
    const imageId = await resolveStorageImage(shell, prior?.imageId || profile.dockerImage, plan, !prior && !profile.prebuiltImage, this.registryCredentials);
    await this.inspectAcceptedStorage(shell, plan);
    checkBindMounts();
    this.admittedProfileStorage.set(profile, {planDigest:plan.digest, imageId, imageReference:profile.dockerImage, checkBindMounts});
    return profile;
  }

  /** Explicit infrastructure replacement uses this before stopping the existing container. */
  async preflightInfraStorage(input: InfraService, context: {assertCurrent?: (step: string) => void; allowOriginalRuntime?: boolean} = {}): Promise<InfraService> {
    const service = structuredClone(input), shell = this.qualifiedShell(context.assertCurrent);
    if (context.allowOriginalRuntime) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(service.containerName)) throw new UnsafeDeploymentStorageError(service.id, 'storage-original-container-unknown');
      const original = await shell.exec(`docker inspect --format='{{json .Id}}|{{json .State.Status}}|{{json .Name}}' ${this.shellQuote(service.containerName)}`, {executionLane:'observation'});
      if (original.exitCode === 0) {
        try {
          const [id, status, name, extra] = original.stdout.trim().split('|').map(x => JSON.parse(x));
          if (extra !== undefined || !/^[a-f0-9]{64}$/.test(id) || name !== '/' + service.containerName || !['running','exited','created'].includes(status)) throw new Error();
          this.admittedInfraStorage.set(service, {planDigest:'original:'+id,imageId:'',imageReference:service.dockerImage,originalContainerId:id});
          return service;
        } catch { throw new UnsafeDeploymentStorageError(service.id, 'storage-original-container-unknown'); }
      }
      const missing = ['Error: No such object: ', 'Error: no such object: ', 'error: no such object: ', 'Error response from daemon: No such container: '].map(prefix => prefix + service.containerName);
      const absent = original.exitCode === 1 && ['', '[]'].includes(original.stdout.trim()) && missing.includes(original.stderr.trim());
      if (!absent) throw new UnsafeDeploymentStorageError(service.id, 'storage-original-container-unknown');
    }
    assertInfraStorageBoundary(service, this.config);
    const plan = infraStoragePlan(service, this.config);
    await this.inspectAcceptedStorage(shell, plan);
    const imageId = await resolveStorageImage(shell, service.dockerImage, plan, true, this.registryCredentials);
    await this.inspectAcceptedStorage(shell, plan);
    this.admittedInfraStorage.set(service, {planDigest:plan.digest, imageId, imageReference:service.dockerImage});
    return service;
  }

  async runService(
    entry: BranchEntry,
    profile: BuildProfile,
    service: ServiceState,
    onOutput?: (chunk: string) => void,
    customEnv?: Record<string, string>,
    context: Pick<ContainerRemoveContext, 'requestId' | 'operationId' | 'actor' | 'trigger'> & {
      operationGeneration?: number;
      assertCurrent?: (step: string) => void;
      preserveContainerNames?: readonly string[];
      onRuntimeCreated?: (service: ServiceState) => Promise<void>;
      prepareMigration?: (runtime: import('./sqlserver-preview.js').MigrationRuntime) => Promise<void>;
      sourceCheckout?: { path: string; commitSha: string };
      /**
       * 极速版镜像拉取失败、即将回退**源码编译**前调用。极速版部署不占全局
       * 构建槽（build-gate，见 branches.ts 部署循环），但回退到源码编译就是
       * 真实的 CPU 密集构建了——调用方在这里补 acquireBuildSlot，防止拉取
       * 失败风暴让编译绕过闸门（2026-07-16 队列堵死复盘）。
       */
      onSourceCompileFallback?: () => Promise<void>;
      /** 调用方在容器存活检查后还会执行服务端口就绪探测。 */
      readinessFollows?: boolean;
      sourceStartAdmission?: SourceStartAdmission;
      /**
       * 版本台账里该分支该服务的历史构建镜像（由新到旧）。预构建镜像拉不到时，
       * 用来找「上一版可复用镜像」，避免明明组件没改却在宿主全量重编
       *（2026-07-27 宕机的临门一脚，见 services/prebuilt-reuse.ts）。
       */
      ledgerImages?: readonly string[];
      /**
       * 该组件（profile.workDir 子树）在 fromSha 与当前部署 commit 之间是否**没有**
       * 任何改动。由调用方在 worktree 里 git diff 判定；查不出来必须返回 false。
       */
      isComponentUnchangedSince?: (fromSha: string, toSha: string, scopePaths: readonly string[]) => Promise<boolean>;
      /**
       * 本次部署刚 pull 到的完整提交（2026-10-08，方案甲）。比镜像标签锁定的提交新时，
       * 先试这个提交的 CI 镜像，拉不到再走原来的候选链。只在调用方确实 pull 过、且没有
       * 显式点名提交时传入。
       */
      latestCommitSha?: string;
      /** 已准入CI产物的完整提交，源码挂载更新不能改写实际镜像版本。 */
      artifactCommitSha?: string;
      /** 用上了最新提交的镜像：调用方据此把部署记录改成实际落地的提交。 */
      onLatestCommitImage?: (commitSha: string) => void;
    } = {},
  ): Promise<void> {
    const storageAdmission = this.admittedProfileStorage.get(profile);
    storageAdmission?.checkBindMounts();
    context = {...context, sourceCheckout: context.sourceCheckout ? {...context.sourceCheckout} : undefined};
    profile = structuredClone(profile);
    entry = {...entry};
    profile = this.networkResolver?.resolveProfileStorage?.(entry,profile) || profile;
    if (this.networkResolver?.isGithubExpressLocked?.(entry.projectId)) {
      if (!validExpressRuntime(profile)) throw new GithubExpressError();
      delete profile.sourceFallbackProfile;
    }
    const resourceFlags = [...workloadCgroupFlags(), ...dockerRuntimeResourceFlags(profile.resources)];
    if (customEnv) customEnv = {...customEnv};
    if (profile.staticWeb) {
      if (profile.resources?.enforceRuntime) throw new Error('静态文件部署没有可设置限额的运行容器');
      if (!profile.prebuiltImage || profile.managedBuild) throw new Error('静态文件模式只接收 CI 预构建前端产物');
      if (entry.executorId || this.config.mode === 'executor') throw new Error('静态文件预览目前仅支持 CDS 主机部署，请选择主机执行');
      const target = context.artifactCommitSha || entry.pinnedCommit || entry.ciTargetSha || entry.githubCommitSha;
      if (!target) throw new Error('静态文件部署缺少目标提交');
      const check = () => context.assertCurrent?.(`static web deployment ${profile.id}`);
      onOutput?.('── 核验静态前端产物，不启动前端应用容器 ──\n');
      const admitted = await this.inspectDeploymentArtifacts([profile], target, check,
        { projectId: entry.projectId, inspectLocalArtifacts: profile.localArtifact, isComponentUnchangedSince: context.isComponentUnchangedSince });
      if (admitted.state !== 'ready' || admitted.artifacts.length !== 1) throw new Error('静态前端 CI 产物尚未核验就绪');
      const artifact = admitted.artifacts[0];
      check();
      const runtime = await this.staticWebService().prepare({
        identity: { projectId: entry.projectId!, branchId: entry.id, profileId: profile.id },
        serviceName: service.containerName, image: artifact.image, revision: artifact.revision, config: profile.staticWeb,
        // 版本模板使用本次核验产物，兼容全新分支尚无提交缓存。
        env: this.resolveProfileRuntimeEnv({ ...entry, pinnedCommit: undefined, githubCommitSha: artifact.revision }, profile, customEnv), check,
      });
      try { check(); }
      catch (error) { await this.staticWebService().discard(runtime); throw error; }
      service.runtimeKind = 'static'; service.staticWeb = runtime; service.containerId = runtime.id; service.creationIssued = true;
      service.deployedImage = artifact.image; service.deployedMode = profile.activeDeployMode;
      service.networkName = undefined; service.aliasNetworks = []; service.connectedNetworks = [];
      try {
        await context.onRuntimeCreated?.(service);
        check();
        service.hostPort = await this.staticWebService().start(runtime, service.hostPort);
        check();
        this.forgetStoppedStaticSiteName(service.containerName);
      } catch (error) {
        await this.staticWebService().stop(runtime.id);
        await this.staticWebService().discard(runtime);
        throw error;
      }
      this.recordContainerEvent({ severity: 'info', source: 'static-web', action: 'static.start.ready',
        projectId: entry.projectId, branchId: entry.id, profileId: profile.id, operationId: context.operationId,
        message: '静态文件预览已就绪，无独立前端容器', details: { image: artifact.image, revision: artifact.revision, runtimeId: runtime.id } });
      onOutput?.('── 静态文件入口已就绪，复用 CDS 进程 ──\n');
      return;
    }
    service.staticWeb = undefined; service.runtimeKind = undefined;
    let shell = this.qualifiedShell(context.assertCurrent);
    const phaseOwner = { projectId: entry.projectId, branchId: entry.id, profileId: profile.id, operationId: context.operationId, operationGeneration: context.operationGeneration };
    let installedPhaseOwner: { owner: DeploymentPhaseOwner; check: () => void } | undefined; // 仅CPU占位跟随持有者结束。
    const phaseCheck = () => context.assertCurrent?.(`deployment phase ${profile.id}`);
    let releaseStart: (() => void) | undefined, releaseOwnMemory: (() => boolean) | undefined;
    let creationIssued = false, runtimeCommandSettled = false, activationIssued = false;
    let attemptRuntime: import('../types.js').ServiceRuntimeRef | undefined;
    // 新部署显式指定新目录；同一源码服务重启沿用实际挂载目录，避免回到可变分支目录。
    const sourceCheckout = context.sourceCheckout || (!profile.prebuiltImage && service.sourceCheckoutPath && service.sourceCommitSha
      ? { path: service.sourceCheckoutPath, commitSha: service.sourceCommitSha } : undefined);
    if (sourceCheckout) {
      const sourceWorkDir = path.resolve(sourceCheckout.path, profile.workDir || '.');
      const relative = path.relative(path.resolve(sourceCheckout.path), sourceWorkDir);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('服务工作目录超出本次部署源码，已拒绝启动');
      }
      if (!context.sourceCheckout) {
        const head = await shell.exec('git rev-parse HEAD', { cwd: sourceCheckout.path });
        if (head.exitCode !== 0 || head.stdout.trim().toLowerCase() !== sourceCheckout.commitSha.toLowerCase()) {
          throw new Error('原部署源码不可用或提交不一致，请重新部署服务');
        }
      }
      entry = { ...entry, worktreePath: sourceCheckout.path };
      if (!profile.prebuiltImage) entry = { ...entry, githubCommitSha: sourceCheckout.commitSha, ciTargetSha: undefined };
    }
    assertProfileStorageBoundary(profile, entry.worktreePath);
    const acceptedStoragePlan = withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(entry, profile, this.config)));
    const checkBindMounts = this.bindMountInspector(acceptedStoragePlan);
    const originalAssertCurrent = context.assertCurrent;
    context = {...context, assertCurrent: step => { originalAssertCurrent?.(step); checkBindMounts(); }};
    shell = guardBindMountShell(shell, checkBindMounts);
    if (storageAdmission && (storageAdmission.planDigest !== acceptedStoragePlan.digest || storageAdmission.imageReference !== profile.dockerImage)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-admission-changed');
    await this.inspectAcceptedStorage(shell, acceptedStoragePlan);
    let managedCommitSha: string | undefined;
    if (profile.managedBuild) {
      managedCommitSha = sourceCheckout?.commitSha;
      if (!managedCommitSha) {
        const head = await shell.exec('git rev-parse HEAD', { cwd: entry.worktreePath, timeout: 3000 });
        context.assertCurrent?.(`managed source identity ${profile.id}`);
        if (head.exitCode === 0 && /^[0-9a-f]{40}$/i.test(head.stdout.trim())) managedCommitSha = head.stdout.trim().toLowerCase();
      }
      if (!managedCommitSha || !/^[0-9a-f]{40}$/i.test(managedCommitSha)) throw new Error('受管源码目标尚未确认，请准备项目源码后重试');
    }
    const network = this.getNetworkForProject(entry.projectId);
    await this.ensureNetwork(network);
    const managedArtifactReady = !!profile.managedBuild || profile.localArtifact === true;
    let localArtifactCommitSha: string | undefined;
    if (profile.managedBuild) {
      profile = await this.buildManagedArtifact(
        entry,
        profile,
        service,
        managedCommitSha!,
        network,
        customEnv,
        onOutput,
        context.assertCurrent,
      );
    } else if (profile.localArtifact) {
      const target = context.artifactCommitSha || sourceCheckout?.commitSha || entry.pinnedCommit || entry.ciTargetSha || entry.githubCommitSha;
      if (!target || !/^[0-9a-f]{40}$/i.test(target)) throw new Error('本地产物目标尚未确认，请选择完整部署版本后重试');
      const admitted = await this.inspectDeploymentArtifacts([profile], target,
        () => context.assertCurrent?.(`local artifact identity ${profile.id}`), { projectId: entry.projectId, inspectLocalArtifacts: true,
          localStorageImageId: storageAdmission?.imageId,
          isComponentUnchangedSince: context.isComponentUnchangedSince });
      if (admitted.state !== 'ready') throw new Error('本地产物的实际提交、平台或访问无法确认，请检查执行器或重新生成该版本');
      // 已有仓库内容摘要保留其可跨执行器取回的引用；可变本地标签才收敛为本机固定ID。
      const originalImage = profile.dockerImage;
      profile = admittedArtifactProfile({ ...profile, localArtifact: false }, admitted);
      if (originalImage === admitted.artifacts[0].image) profile.dockerImage = originalImage;
      localArtifactCommitSha = admitted.artifacts[0].revision;
    }
    const profileAliases = computeProfileAliases(
      profile.id,
      this.getProjectMarkers(entry.projectId),
    );
    // 分支级网络隔离（默认开，全局 env 逃生）：app 容器主网 = 分支网（app 别名仅本分支可见），
    // 运行后再连共享网（无别名，仅为可达共享 infra mysql/redis）。这样一个分支随便部署多少
    // 容器都只落在自己的分支网，杜绝「app 别名跨分支串流」（apigateway 拆服务案例）。未隔离时
    // netPlan 退化为「共享网 + app 别名」= 现状，零回归。详见 branch-network.ts / design 文档。
    const baseNetPlan = resolveAppNetworkPlan({
      isolated: branchNetworkIsolationEnabled(process.env),
      sharedNetwork: network,
      branchId: entry.id,
      aliases: profileAliases,
    });
    const netPlan = service.networkName && service.networkName !== baseNetPlan.runNetwork
      ? { ...baseNetPlan, runNetwork: service.networkName,
        connectNetworks: [...new Set([network, ...baseNetPlan.connectNetworks])].filter(value => value !== service.networkName) }
      : baseNetPlan;
    if (entry.replacementNetworks?.includes(netPlan.runNetwork)) await this.ensureReplacementNetwork(entry, netPlan.runNetwork, context.assertCurrent);
    else if (netPlan.runNetwork !== network) await this.ensureNetwork(netPlan.runNetwork);
    // 陈旧别名清理必须扫「别名实际注册的那张网」（Bugbot Medium）：隔离开启后 app 的 --network-alias
    // 落在分支网（cds-br-*）而非共享项目网，若仍扫共享网会**看不到** app 别名 → 失败/半成功重部署后
    // 分支网上残留同别名的僵尸端点（DNS 轮询又回来了）。故传 netPlan.runNetwork（隔离=分支网，未隔离=共享网）。

    // 部署模式在进入运行前保持明确；预构建产物缺失时不改变为源码命令。
    let command = profile.command || '';
    // 2026-06-23 极速版：预构建镜像自带 ENTRYPOINT（api=`dotnet PrdAgent.Api.dll`,
    // admin=`serve -s dist`）,允许 command 为空 —— 此时不 `sh -c` 包装,直接用
    // 镜像默认 ENTRYPOINT/CMD 启动。非预构建模式仍强制要求 command。
    const usePrebuiltEntrypoint = profile.prebuiltImage === true && !command;
    if (!command && !usePrebuiltEntrypoint) {
      throw new Error(`构建配置 "${profile.id}" 缺少 command 字段`);
    }

    // 极速版：运行前显式 docker pull 外部 ghcr 镜像（按 commit SHA tag 不可变）。
    // 显式 pull 而非依赖 docker run 隐式拉取,是为了把「镜像缺失/拉取失败」第一时间
    // 暴露给用户（对应「等待+提示,手动切回源码编译」兜底），并在 SSE 日志给反馈
    // 而非空白等待。
    // 方案甲：用上了「刚 pull 到的提交」的镜像时，容器里注入的提交号元数据（GIT_COMMIT /
    // CDS_COMMIT_SHA / VITE_BUILD_ID）也要跟着写这个提交，否则应用自报的版本还是旧提交。
    let runCommitSha: string | undefined = localArtifactCommitSha || managedCommitSha || context.artifactCommitSha;
    if (profile.prebuiltImage === true && !managedArtifactReady) {
      // 极速版「逐组件有序回退」(用户 2026-06-23 决策 + Codex P1)：CI 按 path-filter 只构建
      // 改动的组件(不重复构建),所以某 commit 可能缺本组件镜像。按**有序回退链**尝试:
      //   ① 本 commit 镜像(dockerImage,:sha-<X>)
      //   ② fallbackImage 链:先 :branch-<slug>(本分支该组件最近一次构建,保住本分支已有改动)
      //      再 :branch-main(本分支从未构建过该组件时退到主分支)。
      // 任一拉到即用它跑容器,**不硬失败**;全部拉不到才报错。
      const isUnresolved = (im: string): boolean => {
        if (!im) return true;
        if (im.includes('${')) return true; // 模板变量没解析
        const tag = im.includes(':') ? im.slice(im.lastIndexOf(':') + 1) : '';
        return tag === '' || tag.endsWith('-'); // tag 被空串替换成 :sha-/:branch-
      };
      const primary = (profile.dockerImage || '').trim();
      const targetSha = targetShaOf(primary);
      const buildScope = normalizeBuildScope(profile.buildScope);
      const fallbackList = normalizeFallbackImages(profile.fallbackImage);
      const candidates: Array<{ image: string; kind: 'latest' | 'primary' | 'fallback' }> = [];
      const seen = new Set<string>();
      // 方案甲：代码已经 pull 到比镜像标签更新的提交时，先试那个提交的 CI 镜像。
      // per-SHA 标签只有 CI 构建完才存在，拉得到即就绪；拉不到原样走下面的链。
      const latestImage = isUnresolved(primary) ? null : latestCommitImage(primary, context.latestCommitSha);
      if (latestImage) { candidates.push({ image: latestImage, kind: 'latest' }); seen.add(latestImage); }
      if (!isUnresolved(primary) && !seen.has(primary)) { candidates.push({ image: primary, kind: 'primary' }); seen.add(primary); }
      for (const fb of fallbackList) {
        if (isUnresolved(fb) || seen.has(fb)) continue;
        candidates.push({ image: fb, kind: 'fallback' });
        seen.add(fb);
      }

      let pulledImage: string | null = null;
      let lastDetail = '';
      // Bugbot Medium「Unresolved tag skips source fallback」：tag 未解析（空 SHA /
      // 未展开 ${} / 无候选）时，**不再**提前硬抛 —— 走下面统一的 `!pulledImage` 分支，
      // 同样自动回退源码编译。只有连源码模式都没有时才硬失败。
      if (candidates.length === 0) {
        lastDetail = `极速版镜像 tag 未解析且无可用回退镜像: ${primary || '(空)'} —— 缺 commit SHA / 分支 slug。`;
        onOutput?.(`── ${lastDetail} ──\n`);
        this.recordContainerEvent({
          severity: 'warn',
          source: 'cds-container-service',
          action: 'app.pull.unresolved-tag',
          message: `prebuilt image tag unresolved: ${primary}`,
          projectId: entry.projectId,
          branchId: entry.id,
          profileId: profile.id,
          requestId: context.requestId ?? undefined,
          operationId: context.operationId ?? undefined,
          details: { image: primary, fallback: fallbackList, reason: '极速版镜像 tag 模板变量为空/未解析且无回退' },
        });
      } else {
        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i];
          onOutput?.(cand.kind === 'fallback'
            ? `── 本 commit 无该组件 CI 镜像,按回退链尝试 ${cand.image} ──\n`
            : cand.kind === 'latest'
              ? `── 极速版: 代码已更新到 ${(context.latestCommitSha || '').slice(0, 7)}（CDS 记录的是 ${(targetSha || '').slice(0, 7)}），先拉这个提交的 CI 镜像 ${cand.image} ──\n`
              : `── 极速版: 拉取 CI 预构建镜像 ${cand.image}（CDS 不再本机编译）──\n`);
          context.assertCurrent?.(`runService before docker-pull ${profile.id}`);
          // shellQuote 兜底（Codex P1「Validate extra-profile override images before deploy」）：cand.image
          // 来自 resolved profile 的 dockerImage,而 profile-overrides PUT 可对分支额外服务覆盖 dockerImage,
          // 绕过 extra-services 的严格镜像校验;裸拼进宿主机 `docker pull` 时 `alpine; touch /tmp/pwn` 这类值
          // 会在 CDS 宿主机执行。这里单引号兜底关掉注入面(入口另有镜像引用白名单作边界防御)。
          const pull = await deploymentPhaseBudget.run('pull', phaseOwner,
            () => pullRegistryCandidate(shell, cand.image,
              { store: this.registryCredentials, projectId: entry.projectId, requestId: context.requestId ?? undefined }), { check: phaseCheck });
          if (pull.stdout) onOutput?.(pull.stdout + '\n');
          if (pull.exitCode === 0 && cand.kind === 'latest') {
            pulledImage = cand.image;
            const latestSha = (context.latestCommitSha || '').trim().toLowerCase();
            this.recordContainerEvent({
              severity: 'info',
              source: 'cds-container-service',
              action: 'app.pull.latest-commit-image',
              message: `used CI image of the freshly pulled commit instead of the recorded one: ${cand.image}`,
              projectId: entry.projectId,
              branchId: entry.id,
              profileId: profile.id,
              requestId: context.requestId ?? undefined,
              operationId: context.operationId ?? undefined,
              details: {
                image: cand.image,
                latestCommitSha: latestSha,
                recordedCommitSha: targetSha,
                reason: 'CDS 记录的提交落后于本次 pull 到的代码（常见于关闭了 push 事件的项目），按最新提交取 CI 镜像',
              },
            });
            runCommitSha = latestSha;
            context.onLatestCommitImage?.(latestSha);
            break;
          }
          if (pull.exitCode === 0 && cand.kind === 'primary') {
            pulledImage = cand.image;
            break;
          }
          if (cand.kind === 'latest') {
            // 最新提交还没有 CI 镜像（CI 多半还在跑，约几分钟）：不是错误，退回已记录的提交。
            lastDetail = (pull.stderr || pull.stdout || '').trim();
            onOutput?.(`── 提交 ${(context.latestCommitSha || '').slice(0, 7)} 的 CI 镜像还没就绪，改用 CDS 记录的提交 ──\n`);
            continue;
          }
          if (pull.exitCode === 0) {
            // 浮动 tag 只证明“拉到了一个镜像”，不证明它属于本次提交。读取 CI 写入的
            // OCI revision，再用 Git 判断该组件从镜像版本到目标版本是否完全没变。
            // 无标签、无构建范围、无法比较或确有变化都拒绝，最终走源码构建。
            const inspect = await shell.exec(
              `docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ${this.shellQuote(cand.image)}`,
            );
            const proof = await proveFallbackImage({
              revision: inspect.exitCode === 0 ? inspect.stdout : null,
              targetSha,
              buildScope,
              isComponentUnchangedSince: context.isComponentUnchangedSince,
            });
            if (proof.accepted) {
              pulledImage = cand.image;
              const proofText = proof.reason === 'exact-target'
                ? `镜像 revision 与目标提交一致（${proof.revision!.slice(0, 7)}）`
                : `组件构建输入在 ${proof.revision!.slice(0, 7)}..${proof.targetSha!.slice(0, 7)} 间无差异`;
              onOutput?.(`── 回退镜像内容校验通过: ${proofText} ──\n`);
              this.recordContainerEvent({
                severity: 'info',
                source: 'cds-container-service',
                action: 'app.pull.fallback-provenance-accepted',
                message: `fallback image provenance accepted: ${cand.image}`,
                projectId: entry.projectId,
                branchId: entry.id,
                profileId: profile.id,
                requestId: context.requestId ?? undefined,
                operationId: context.operationId ?? undefined,
                details: {
                  image: cand.image,
                  revision: proof.revision,
                  targetSha: proof.targetSha,
                  buildScope,
                  proof: proof.reason,
                },
              });
              break;
            }
            const rejectionText = {
              'missing-revision': '镜像没有完整的源码 revision 标签',
              'missing-target': '本次部署没有可核对的目标 commit',
              'missing-build-scope': '项目没有声明与 CI 一致的组件构建范围',
              'missing-comparator': '当前部署链路无法执行组件差异比较',
              'comparison-unavailable': '本轮 Git 比较未完成，无法确认镜像等价',
              'component-changed-or-unverifiable': '组件已有变化或 Git 无法完成差异比较',
              'exact-target': '镜像 revision 与目标提交一致',
              'component-unchanged': '组件构建输入没有变化',
            }[proof.reason];
            lastDetail = `回退镜像 ${cand.image} 无法证明与目标提交等价：${rejectionText}`;
            const hasNext = i < candidates.length - 1;
            onOutput?.(`── ${lastDetail}${hasNext ? `，继续尝试 ${candidates[i + 1].image}` : '，不运行该镜像'} ──\n`);
            this.recordContainerEvent({
              severity: 'warn',
              source: 'cds-container-service',
              action: 'app.pull.fallback-provenance-rejected',
              message: `fallback image provenance rejected: ${cand.image}`,
              projectId: entry.projectId,
              branchId: entry.id,
              profileId: profile.id,
              requestId: context.requestId ?? undefined,
              operationId: context.operationId ?? undefined,
              details: {
                image: cand.image,
                revision: proof.revision,
                targetSha: proof.targetSha,
                buildScope,
                reason: proof.reason,
              },
            });
            continue;
          }
          lastDetail = (pull.stderr || pull.stdout || '').trim();
          const hasNext = i < candidates.length - 1;
          onOutput?.(`── 拉取失败: ${lastDetail}${hasNext ? `（改用下一个回退镜像 ${candidates[i + 1].image}）` : ''} ──\n`);
        }
      }

      // 复用上一版镜像（2026-07-27 宕机复盘 P1，判定见 services/prebuilt-reuse.ts）。
      //
      // 拉不到 per-SHA 镜像 = CI 没为这个 sha 构建过该组件，只有两种可能：组件本次
      // 没变（path filter 跳过），或 CI 未完成/失败。前者复用上一版**逐字节等价**且
      // 免掉一次宿主重编；后者复用就是静默发旧代码。用 git 在 worktree 里比该组件
      // 子树有无差异来区分，判不出来一律当作有变更、照旧重编。
      //
      // 事故当天三个组件（admin/api/llmgw-web）全属前者，却全都被拉去宿主重编，
      // 同时打满 CPU 与磁盘——这段就是那一脚的止损点。
      // 比较基准是**本次要部署的目标 commit**（intendedImage tag 里的 sha），
      // 不是 worktree HEAD（Codex PR #1275 P1）：锁定版本 / 极速版锁 CI SHA 时
      // 两者不同，对着 HEAD 比会在「目标版本改了、更晚的 HEAD 又 revert 了」这种
      // 情形下得出「没变」的错误结论，安静地拿旧镜像顶替用户点名的版本。
      // 取不到目标 sha 就没有可信基准，直接不复用。
      // 比的是 **CI 构建输入范围**（buildScope），不是运行时挂载目录（workDir）。
      // 本仓库 compose 里 api/admin/llmgw 全写 `.:/repo` → workDir 恒为 `.`，
      // 拿它 `git diff -- .` 等于比整个仓库：那次只改 cds/** 的提交照样"有差异"，
      // 判定为组件变了 → 不复用 → 照旧三个组件同时在宿主重编。也就是说，不修这条
      // 本 PR 的止损点在真实配置下**一次都不会触发**（Codex PR #1275 三轮 P1）。
      // 未声明 buildScope 一律不复用（fail-closed）：范围声明得太窄会把旧镜像当新
      // 代码发出去，比多编译一次危险得多。
      if (!pulledImage && targetSha && !buildScope) {
        onOutput?.('── 该组件未声明 CI 构建范围（buildScope），不做「无变更复用上一版镜像」判断，按原路径继续 ──\n');
      }
      if (!pulledImage && context.isComponentUnchangedSince && buildScope && targetSha) {
        const reuseCands = collectReuseCandidates({
          intendedImage: primary,
          runningImage: service.deployedImage,
          ledgerImages: context.ledgerImages,
        });
        let picked: ReuseCandidate | null = null;
        for (const cand of reuseCands) {
          const unchanged = await context.isComponentUnchangedSince(cand.sha, targetSha, buildScope)
            .catch(() => false);
          if (unchanged) { picked = cand; break; }
        }
        if (picked) {
          // 在跑的那一版镜像本机一定有；台账里的历史版本可能已被镜像回收清掉，
          // 故仍要确认本地存在或能拉到，拉不到就继续往下走源码编译。
          const rePull = await deploymentPhaseBudget.run('pull', phaseOwner,
            () => pullRegistryCandidate(shell, picked.image,
              { store: this.registryCredentials, projectId: entry.projectId, requestId: context.requestId ?? undefined },
              async () => (await shell.exec(`docker image inspect ${this.shellQuote(picked.image)}`)).exitCode === 0),
            { check: phaseCheck });
          const usable = rePull.exitCode === 0;
          if (usable) {
            pulledImage = picked.image;
            onOutput?.(`── 本组件此次无代码变更（${buildScope.join(' ')} 在 ${picked.sha.slice(0, 7)}..${targetSha.slice(0, 7)} 间无差异），复用上一版镜像 ${picked.image}，不在宿主重编 ──\n`);
            this.recordContainerEvent({
              severity: 'info',
              source: 'cds-container-service',
              action: 'app.pull.reuse-previous-image',
              message: `component unchanged, reused previous image ${picked.image} instead of host source-build`,
              projectId: entry.projectId,
              branchId: entry.id,
              profileId: profile.id,
              requestId: context.requestId ?? undefined,
              operationId: context.operationId ?? undefined,
              details: {
                intendedImage: primary,
                reusedImage: picked.image,
                reusedFromSha: picked.sha,
                comparedAgainstSha: targetSha,
                origin: picked.origin,
                buildScope,
                reason: 'CI 因该组件无变更跳过构建；复用等价镜像，避免宿主全量重编',
              },
            });
          }
        }
      }

      if (!pulledImage) {
        // 冻结长期蓝本要求显式选择源码模式；预构建缺失不能改变已受理的部署模式。
        onOutput?.('── 必需预构建产物未就绪，保留旧服务；等待CI或明确选择源码模式后重试 ──\n');
        this.recordContainerEvent({ severity: 'warn', source: 'cds-container-service', action: 'app.pull.source-fallback-blocked',
          message: 'Prebuilt artifact unavailable; source mode was not explicitly selected', projectId: entry.projectId,
          branchId: entry.id, profileId: profile.id, requestId: context.requestId ?? undefined, operationId: context.operationId ?? undefined,
          command: { name: 'docker pull', exitCode: 1, stdoutPreview: '', stderrPreview: lastDetail },
          details: { images: candidates.map(candidate => candidate.image), implicitSourceBuildBlocked: true } });
        throw new Error('必需预构建产物未就绪，部署未转为源码编译；请等待正确CI产物，或明确选择源码模式后重试');
      } else {
        // 用实际拉到的镜像(可能是回退主分支镜像)跑容器:下游 docker run 读 profile.dockerImage。
        if (pulledImage !== profile.dockerImage) profile.dockerImage = pulledImage;
        onOutput?.(`── 镜像就绪: ${pulledImage} ──\n`);
      }
    }

    // Pin the selected actual image and inspect all VOLUME declarations before any old runtime action.
    const runImageReference = storageAdmission?.imageReference || profile.dockerImage;
    profile.dockerImage = await resolveStorageImage(shell, storageAdmission?.imageId || profile.dockerImage, acceptedStoragePlan, !storageAdmission, this.registryCredentials);
    await this.inspectAcceptedStorage(shell, acceptedStoragePlan);
    const compatibilityAssets = await preparePreviewCompatibilityAssets({
      repo: this.config.repoRoot, entry, profile, shell, projectEnv: customEnv, scope: process.env.CDS_PREVIEW_COMPAT_SCOPE,
    });
    const runtimePlan = compatibilityAssets ? withPreviewCompatibilityAssets(acceptedStoragePlan, compatibilityAssets) : acceptedStoragePlan;
    const { containerWorkDir, volumeFlags, isNodeContainer, skipSrcMount, runtimeStoragePlan } =
      await this.buildProfileVolumeFlags(entry, profile, command, onOutput, runtimePlan);
    const checkRuntimeBinds = this.bindMountInspector(runtimeStoragePlan);
    checkBindMounts();
    shell = guardBindMountShell(shell, checkRuntimeBinds);
    // 全部镜像/本地产物核验结束后才清理旧别名；失败不会在拉取前拆掉可用服务。
    context.assertCurrent?.(`runService before alias cleanup ${profile.id}`);
    await this.pruneStaleAppContainersForProfile(entry, profile, service, netPlan.runNetwork, profileAliases, onOutput, context);

    // 旧容器移除放在极速版拉取/回退闸**之后**（Codex P2「Queue fallback builds
    // before removing live containers」）：镜像拉取失败回退源码编译时，回退钩子
    // 可能在全局构建队列里排队——若像旧实现那样在函数开头就 docker rm，健康的
    // 旧预览会在整个排队 + 构建期间白宕机。移到这里，拉取/排队期间旧容器持续
    // 服务，真正要 docker run 前才替换。
    context.assertCurrent?.(`runService before pre-run-rm ${profile.id}`);
    this.noteLifecycleIntent(service.containerName, 'cds-pre-run-replace', '部署前替换同名旧容器', {
      projectId: entry.projectId,
      branchId: entry.id,
      profileId: profile.id,
      requestId: context.requestId ?? null,
      operationId: context.operationId ?? null,
      actor: context.actor ?? null,
      trigger: context.trigger ?? null,
      operation: 'deploy-pre-run-replace',
      source: 'container.runService',
    });
    const preRunRemove = await shell.exec(`docker rm -f ${service.containerName}`);
    this.recordContainerEvent({
      severity: preRunRemove.exitCode === 0 ? 'info' : 'warn',
      source: 'cds-container-service',
      action: 'app.pre-run-rm',
      message: `pre-run cleanup for ${service.containerName}`,
      projectId: entry.projectId,
      branchId: entry.id,
      profileId: profile.id,
      requestId: context.requestId ?? undefined,
      operationId: context.operationId ?? undefined,
      containerName: service.containerName,
      command: {
        name: 'docker rm -f',
        exitCode: preRunRemove.exitCode,
        stdoutPreview: preRunRemove.stdout,
        stderrPreview: preRunRemove.stderr,
      },
      details: {
        operation: 'deploy-pre-run-replace',
        reason: '部署前替换同名旧容器',
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
      },
    });

    const resolvedEnv = this.resolveProfileRuntimeEnv(
      // 已选定不可变产物/源码的实际提交优先于分支缓存的另一次 CI 目标。
      runCommitSha ? { ...entry, pinnedCommit: undefined, ciTargetSha: undefined, githubCommitSha: runCommitSha } : entry,
      profile,
      customEnv,
    );

    await context.prepareMigration?.({
      env: resolvedEnv, imageId: profile.dockerImage, commitSha: runCommitSha,
      defaultEntrypoint: usePrebuiltEntrypoint && profile.entrypoint === undefined,
    });
    const envFilePath = this.writeEnvFile(resolvedEnv);
    const envFlag = `--env-file "${envFilePath}"`;

    try {
      onOutput?.(usePrebuiltEntrypoint
        ? `── 运行: ${profile.dockerImage}（镜像默认 ENTRYPOINT）──\n`
        : `── 运行: ${command} ──\n`);
      // Bugbot 2026-05-06 1f32c1da:之前 log 的条件是 isNodeContainer && !skipSrcMount,
      // 比真正挂 volume 的条件(还要 /\bpnpm\b/.test(command))宽,npm/yarn 项目会
      // 看到"走 docker volume"的误导日志。改为与真实 mount 条件完全一致。
      if (isNodeContainer && !skipSrcMount && /\bpnpm\b/.test(command)) {
        onOutput?.(`── Node.js 容器: 运行源码只读；可写缓存必须显式声明稳定归属──\n`);
      }

      // Phase 7 fix(B10,2026-05-01)— --entrypoint 覆盖。
      // 默认不传(走 image 自带 ENTRYPOINT)。指定时:
      //   - profile.entrypoint === ""    →  --entrypoint=""(清空 wrapper,最常用)
      //   - profile.entrypoint === "sh"  →  --entrypoint sh(单 token 覆盖)
      // 用于 image 自带 wrapper ENTRYPOINT 跟 CDS 部署模式不兼容时(Twenty CRM 实战)。
      //
      // Bugbot fix(PR #521 第十三轮 Bug 3)— Docker --entrypoint 只接收
      // 单个可执行 token,**不**接受 "sh -c" 这种多词形式(Docker 会查找
      // 字面文件名 "sh -c" 启动失败 "executable file not found")。CDS 默认
      // 已用 sh -c "command" 包装应用 command(line 467-ish),
      // 想强制 sh -c 行为只需 cds.entrypoint: "" 清空 wrapper 即可。
      const entrypointFlags = this.buildEntrypointFlags(profile, onOutput);

      // Bug D fix(2026-05-10) — profile 容器需要 --network-alias,否则 network
      // 内只能用 container_name(全局唯一长名 cds-app-...) 互访,不能用短 service 名。
      // 同 infra 的 B15 修法:加 alias 让同 project network 内 `getent hosts <name>`
      // 能解析到这个 profile。alias 列表:
      //   1. profile.id        — SSOT,如 'imp-api-mdimp' / 'mysql-mdimp'
      //   2. shortAlias        — 去掉项目后缀,如 'imp-api' / 'mysql'(如果与
      //      profile.id 不同)
      // 多 alias 用多个 --network-alias 标志(docker 支持任意多个)。
      const profileAliasFlags = profileAliases.map((a) => `--network-alias ${a}`);

      // 给源码 build/install 动词降调度优先级(nice)，让编译不饿死同机预览/代理。
      // 仅作用于 sh -c "command" 源码路径；极速版预构建镜像(usePrebuiltEntrypoint)不经过。
      if (!usePrebuiltEntrypoint) command = sourceWorkspaceCommand(runtimeStoragePlan, niceBuildCommands(command));

      // 防御性兜底（根治 `Unable to find image 'sh:latest'`）：到这一步 dockerImage 绝不能为空。
      // 空镜像会让 `docker run ... <labels>  sh -c "..."` 把命令 token `sh` 当成镜像名去拉，报
      // `sh:latest` not found，**掩盖真正根因**（镜像解析成空，多由 branch override 的 null 哨兵
      // 覆盖 baseline 引起——已由 sanitizeProfileOverride 根治）。此处再加一道断言：任何残留路径
      // 都明确失败 + 指出原因，而不是误判成 docker 镜像问题。
      const runImage = (profile.dockerImage || '').trim();
      if (!runImage || runImage.includes('${')) {
        throw new Error(
          `部署中止：构建配置 '${profile.id}' 解析出的镜像为空或未解析（dockerImage=${JSON.stringify(profile.dockerImage)}）。`
          + ` 常因 branch override 把结构字段持久化成 null 覆盖了 baseline 镜像（见 sanitizeProfileOverride）。`
          + ` 这不是 Docker/容器问题，是 CDS 的 profile 解析问题。`,
        );
      }

      // 分支级隔离的启动时序（Codex P1,2026-06-29）：隔离时 app 容器主网=分支网,还需连共享 infra 网
      // 才能解析 mysql/redis/mongo。若用 `docker run -d` 先把进程拉起、再 `docker network connect`,
      // 那些在 entrypoint 阶段就开 DB 连接的镜像(极速版/API)会在 infra 网连上之前连库失败。
      // 修复:隔离时改用 create → connect(infra) → start 时序 —— 进程启动前两张网都已就位,等价于
      // 旧路径下「容器进程开始前就在项目网上」。未隔离(connectNetworks 为空)仍走原 `docker run -d`,零回归。
      const attachSharedBeforeStart = netPlan.connectNetworks.length > 0;
      const mustCreateBeforeStart = attachSharedBeforeStart || runtimeStoragePlan.mounts.some(m => m.kind === 'volume' || m.previewAssets);
      const dockerCreateVerb = mustCreateBeforeStart ? 'docker create' : 'docker run -d';
      attemptRuntime = { containerName: service.containerName, hostPort: service.hostPort };
      const runCmd = [
        dockerCreateVerb,
        `--name ${attemptRuntime.containerName}`,
        `--network ${netPlan.runNetwork}`,
        ...profileAliasFlags,
        `-p 127.0.0.1:${service.hostPort}:${profile.containerPort}`,
        ...volumeFlags,
        ...resourceFlags,
        // 容器日志限额（2026-07-27 宕机复盘 P1）：此前所有托管容器都用 docker 默认的
        // 无上限 json-file 驱动，长跑分支的日志能无声吃掉几个 GB（宿主实测
        // /var/lib/docker/containers 3.5GB）。50m x 3 既够排障回看，又给出硬上界。
        ...DOCKER_LOG_LIMIT_FLAGS,
        ...entrypointFlags,
        // 极速版预构建镜像无 command 时,不覆盖 -w（用镜像自带 WORKDIR）也不 sh -c 包装,
        // 直接让镜像 ENTRYPOINT/CMD 启动。
        ...(usePrebuiltEntrypoint ? [] : [`-w ${this.shellQuote(containerWorkDir)}`]),
        envFlag,
        // cds.network 标签保持「共享/项目网」语义（用于按项目归属/孤儿容器清理的 projectIdForDockerNetwork
        // 解析），不跟随实际 run 主网（分支网）。真正的隔离是上面的 `--network <分支网>` + 启动前 connect 共享网，
        // 与标签无关。若把标签写成 cds-br-<id>，孤儿容器(分支已不在 state)将无法按网络名归属到项目。
        this.appLabels(entry.projectId, entry.id, profile.id, network),
        // host-shell 安全（Codex P1「Validate shell-interpolated extra service fields」）：镜像引用与
        // command 都来自用户可控的 BuildProfile（含分支级额外服务），必须对**宿主机 shell** 单引号转义，
        // 否则 dockerImage=`x;rm -rf /` 或 command=`$(...)` 会在 CDS 宿主机上执行（而非仅容器内）。
        // 单引号(shellQuote)让宿主机原样把字符串交给 docker；command 里的 shell 运算符仍由**容器内** sh -c
        // 解释（这才是本意），顺带修了旧双引号写法把 $VAR/$(...) 在宿主机预展开的潜在 bug。
        this.shellQuote(runImage),
        ...(usePrebuiltEntrypoint ? [] : [`sh -c ${this.shellQuote(command)}`]),
      ].join(' ');

      context.assertCurrent?.(`runService before docker-run ${profile.id}`);
      const startCheck = () => {
        phaseCheck();
        if (installedPhaseOwner && this.runtimePhaseOwners.get(service.containerName) !== installedPhaseOwner) throw new Error('部署启动阶段已结束');
      };
      releaseStart = context.sourceStartAdmission && !context.sourceStartAdmission.consumed
        ? context.sourceStartAdmission.take(service.containerName, phaseOwner, profile.resources?.memoryMB, startCheck)
        : await deploymentPhaseBudget.acquire('start', phaseOwner,
          { check: startCheck, memoryMB: profile.resources?.memoryMB, reservationKey: service.containerName });
      releaseOwnMemory = deploymentPhaseBudget.captureMemoryRelease(service.containerName, phaseOwner);
      phaseCheck();
      installedPhaseOwner = { owner: phaseOwner, check: phaseCheck };
      this.runtimePhaseOwners.set(service.containerName, installedPhaseOwner);
      service.creationIssued = true;
      await context.onRuntimeCreated?.(service);
      phaseCheck();
      creationIssued = true; activationIssued = !mustCreateBeforeStart;
      const result = await shell.exec(runCmd);
      runtimeCommandSettled = true;
      const acknowledgedId = result.stdout.trim();
      if (attemptRuntime && result.exitCode === 0 && /^[a-f0-9]{64}$/.test(acknowledgedId)) attemptRuntime.containerId = acknowledgedId;
      phaseCheck();
      if (result.exitCode !== 0) {
        this.recordContainerEvent({
          severity: 'error',
          source: 'cds-container-service',
          action: 'app.run.failed',
          message: `${dockerCreateVerb} failed for ${service.containerName}`,
          projectId: entry.projectId,
          branchId: entry.id,
          profileId: profile.id,
          requestId: context.requestId ?? undefined,
          operationId: context.operationId ?? undefined,
          containerName: service.containerName,
          command: {
            name: 'docker run',
            exitCode: result.exitCode,
            stdoutPreview: result.stdout,
            stderrPreview: result.stderr,
          },
          details: {
            image: profile.dockerImage,
            hostPort: service.hostPort,
            containerPort: profile.containerPort,
            network,
          },
        });
        throw new Error(`启动服务 "${service.containerName}" 失败:\n${combinedOutput(result)}`);
      }
      if (mustCreateBeforeStart && !/^[a-f0-9]{64}$/.test(acknowledgedId)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-container-identity-unknown');
      if (mustCreateBeforeStart) {
        await this.inspectCreatedStorageContainer(shell, acknowledgedId, service.containerName, runImage, runtimeStoragePlan);
        phaseCheck();
      }
      if (/^[a-f0-9]{64}$/.test(acknowledgedId)) {
        service.containerId = acknowledgedId;
        this.forgetStoppedStaticSiteName(service.containerName);
      }
      // 2026-06-24（Bugbot Medium「Fallback mode not recorded」）：在 runService 内
      // 权威钉住**实际**启动用的 deploy mode —— profile 此刻已是回退后的真实 profile
      // （极速版镜像缺失自动回退源码时 = static）。否则上层用未变的 effectiveProfile.
      // activeDeployMode（仍是 express）钉 deployedMode，预览 widget 会把实际跑源码的
      // 分支误标「极速」。下游 deploy 路径改为优先采纳这里钉的值。
      service.deployedMode = profile.activeDeployMode || '';
      service.networkName = netPlan.runNetwork;
      service.aliasNetworks = [netPlan.runNetwork];
      service.connectedNetworks = [];
      service.deployedImage = runImageReference;
      worktreePathActivity.assertClaimable(sourceCheckout?.path ? [sourceCheckout.path] : []);
      service.sourceCheckoutPath = !profile.prebuiltImage ? sourceCheckout?.path : undefined;
      service.sourceCommitSha = !profile.prebuiltImage ? sourceCheckout?.commitSha : undefined;
      await context.onRuntimeCreated?.(service);
      phaseCheck();
      // 分支级隔离：把 app 容器连到共享 infra 网（无别名，仅为可达共享 mysql/redis/mongo）。
      // 隔离时容器是 `docker create` 出来的（进程尚未启动），这里在 start 之前把共享网连上，
      // 保证 entrypoint 阶段就开 DB 连接的镜像在进程跑起来时两张网都已就位（Codex P1）。无别名 = 兄弟
      // 分支无法在共享网上按 app 别名解析到本容器，杜绝串流。未隔离时 connectNetworks 为空，跳过。
      for (const sharedNet of netPlan.connectNetworks) {
        await this.connectContainerToSharedNetwork(service.containerName, sharedNet, {
          projectId: entry.projectId,
          branchId: entry.id,
          profileId: profile.id,
          requestId: context.requestId ?? undefined,
          operationId: context.operationId ?? undefined,
          assertCurrent: context.assertCurrent,
        });
        phaseCheck();
        service.connectedNetworks.push(sharedNet);
        await context.onRuntimeCreated?.(service);
        phaseCheck();
      }
      // 隔离路径用 create，网络就位后再启动进程；未隔离路径已由 `docker run -d` 启动，跳过。
      if (mustCreateBeforeStart) {
        await this.inspectCreatedStorageContainer(shell, acknowledgedId, service.containerName, runImage, runtimeStoragePlan);
        phaseCheck();
        context.assertCurrent?.(`runService before docker-start ${profile.id}`);
        runtimeCommandSettled = false; activationIssued = true;
        const startRes = await shell.exec(`docker start ${acknowledgedId}`);
        runtimeCommandSettled = true;
        phaseCheck();
        if (startRes.exitCode !== 0) {
          this.recordContainerEvent({
            severity: 'error',
            source: 'cds-container-service',
            action: 'app.run.failed',
            message: `docker start failed for ${service.containerName}`,
            projectId: entry.projectId,
            branchId: entry.id,
            profileId: profile.id,
            requestId: context.requestId ?? undefined,
            operationId: context.operationId ?? undefined,
            containerName: service.containerName,
            command: {
              name: 'docker start',
              exitCode: startRes.exitCode,
              stdoutPreview: startRes.stdout,
              stderrPreview: startRes.stderr,
            },
            details: {
              image: profile.dockerImage,
              hostPort: service.hostPort,
              containerPort: profile.containerPort,
              network,
            },
          });
          throw new Error(`启动服务 "${service.containerName}" 失败:\n${combinedOutput(startRes)}`);
        }
      }
      this.recordContainerEvent({
        severity: 'info',
        source: 'cds-container-service',
        action: 'app.run.started',
        message: `docker run started ${service.containerName}`,
        projectId: entry.projectId,
        branchId: entry.id,
        profileId: profile.id,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName: service.containerName,
        command: {
          name: 'docker run',
          exitCode: result.exitCode,
          stdoutPreview: result.stdout,
          stderrPreview: result.stderr,
        },
        details: {
          image: profile.dockerImage,
          hostPort: service.hostPort,
          containerPort: profile.containerPort,
          network,
        },
      });

      // Phase 1: Liveness — verify the container process hasn't crashed immediately.
      // docker run -d returns immediately; the process inside may crash shortly after.
      // Poll a few times to catch early exits (e.g., ENOSPC, missing deps, syntax errors).
      try {
        const intervalSeconds = profile.readinessProbe?.intervalSeconds ?? 2;
        // The previous liveness interval is 2 s; longer HTTP retry intervals still apply in waitForReadiness.
        const pinnedHttp = context.readinessFollows && !profile.readinessProbe?.noHttp && attemptRuntime.containerId
          && Number.isFinite(intervalSeconds) && intervalSeconds > 0
          ? { id: attemptRuntime.containerId, intervalMs: Math.min(2, Math.max(1, intervalSeconds)) * 1000 } : undefined;
        await this.waitForContainerAlive(service.containerName, onOutput, {
          assertCurrent: context.assertCurrent, pinnedHttp,
        });
        phaseCheck();
      } catch (err) {
        phaseCheck();
        const diagnostics = await this.captureContainerDiagnostics(attemptRuntime.containerId || service.containerName, 300);
        phaseCheck();
        const state = diagnostics.inspect?.state as Record<string, unknown> | undefined;
        this.recordContainerEvent({
          severity: 'error',
          source: 'cds-container-service',
          action: isObservationUnknown(err) ? 'app.liveness.unconfirmed' : 'app.early-exit',
          message: (err as Error).message,
          projectId: entry.projectId,
          branchId: entry.id,
          profileId: profile.id,
          requestId: context.requestId ?? undefined,
          operationId: context.operationId ?? undefined,
          containerName: service.containerName,
          status: typeof state?.status === 'string' ? state.status : undefined,
          exitCode: Number.isFinite(Number(state?.exitCode)) ? Number(state?.exitCode) : undefined,
          oomKilled: typeof state?.oomKilled === 'boolean' ? state.oomKilled : undefined,
          inspect: diagnostics.inspect,
          logs: diagnostics.logs,
          error: diagnostics.error || { message: (err as Error).message },
        });
        throw err;
      }
      phaseCheck();
    } catch (error) {
      if (installedPhaseOwner && this.runtimePhaseOwners.get(service.containerName) === installedPhaseOwner) this.runtimePhaseOwners.delete(service.containerName);
      if (releaseStart) {
        releaseStart(); releaseStart = undefined;
        if (!creationIssued) releaseOwnMemory?.();
        else if (runtimeCommandSettled && attemptRuntime) {
          try {
            if (await this.inspectDeploymentMemoryUse(entry, profile.id, attemptRuntime, 5000, activationIssued) === 'unused') releaseOwnMemory?.();
          } catch { /* 物理核验未知时保留原预约和原错误，不重新认领同名新责任。 */ }
        }
      }
      throw error;
    } finally {
      releaseStart?.();
      this.removeEnvFile(envFilePath);
    }
  }

  /**
   * Run a short-lived command in the same profile runtime environment as
   * runService. Database migrations use this so DATABASE_URL, per-branch DB
   * isolation, source mounts, and package caches match the app container.
   */
  async runProfileCommand(
    entry: BranchEntry,
    profile: BuildProfile,
    command: string,
    onOutput?: (chunk: string) => void,
    customEnv?: Record<string, string>,
    context: Pick<ContainerRemoveContext, 'requestId' | 'operationId' | 'actor' | 'trigger'> & {
      assertCurrent?: (step: string) => void;
      timeoutMs?: number;
    } = {},
  ): Promise<ExecResult> {
    profile = structuredClone(profile);
    entry = {...entry};
    profile = this.networkResolver?.resolveProfileStorage?.(entry,profile) || profile;
    if (customEnv) customEnv = {...customEnv};
    let shell = this.qualifiedShell(context.assertCurrent);
    assertProfileStorageBoundary(profile, entry.worktreePath);
    const acceptedStoragePlan = withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(entry, profile, this.config)));
    const checkBindMounts = this.bindMountInspector(acceptedStoragePlan);
    const originalAssertCurrent = context.assertCurrent;
    context = {...context, assertCurrent: step => { originalAssertCurrent?.(step); checkBindMounts(); }};
    shell = guardBindMountShell(shell, checkBindMounts);
    await this.inspectAcceptedStorage(shell, acceptedStoragePlan);
    profile.dockerImage = await resolveStorageImage(shell, profile.dockerImage, acceptedStoragePlan, true, this.registryCredentials);
    await this.inspectAcceptedStorage(shell, acceptedStoragePlan);
    const network = this.getNetworkForProject(entry.projectId);
    await this.ensureNetwork(network);
    // 分支级隔离下，长生命周期 app 容器的 --network-alias 落在分支网（cds-br-*）而非共享项目网。一次性 job
    // （db-init/migration）若仍只挂共享网，就解析不到兄弟 app 的 profile 主机名（如 http://api:8080）——
    // Bugbot「Job containers miss branch app DNS」。故 job 与 app 同口径走 netPlan：隔离时主网=分支网（能解析
    // 兄弟 app 别名）+ 连共享 infra 网（能到 mysql/redis）；job 自身不注册别名（aliases:[]，没人需要解析到它）。
    const netPlan = resolveAppNetworkPlan({
      isolated: branchNetworkIsolationEnabled(process.env),
      sharedNetwork: network,
      branchId: entry.id,
      aliases: [],
    });
    if (netPlan.runNetwork !== network) await this.ensureNetwork(netPlan.runNetwork);

    const resolvedEnv = this.resolveProfileRuntimeEnv(entry, profile, customEnv);
    const envFilePath = this.writeEnvFile(resolvedEnv);
    const envFlag = `--env-file "${envFilePath}"`;
    const { containerWorkDir, volumeFlags, isNodeContainer, skipSrcMount, runtimeStoragePlan } =
      await this.buildProfileVolumeFlags(entry, profile, command, onOutput, acceptedStoragePlan);
    const checkRuntimeBinds = this.bindMountInspector(runtimeStoragePlan);
    checkBindMounts();
    shell = guardBindMountShell(shell, checkRuntimeBinds);

    try {
      if (!command.trim()) {
        throw new Error(`构建配置 "${profile.id}" 缺少迁移命令`);
      }
      onOutput?.(`── 执行一次性命令: ${command} ──\n`);
      if (isNodeContainer && !skipSrcMount && /\bpnpm\b/.test(command)) {
        onOutput?.(`── Node.js 容器: 运行源码只读；可写缓存必须显式声明稳定归属──\n`);
      }

      const entrypointFlags = this.buildEntrypointFlags(profile, onOutput);
      // host-shell 安全（Codex P1）：一次性命令路径与 runService 同口径——dockerImage / command / workdir
      // 均来自用户可控 BuildProfile，对宿主机 shell 走 shellQuote 单引号转义；command 里的运算符仍由容器内
      // sh -c 解释。旧写法 dockerImage 裸拼 + `sh -c "${command.replace(/"/g,'\\"')}"` 双引号可被 $()/反引号
      // 在宿主机预展开/越权执行。
      const jobImage = (profile.dockerImage || '').trim();
      // 容器规格（不含 run 动词 / --network / --rm / --name），隔离与非隔离两条路径共用。
      const jobSpec = [
        ...DOCKER_LOG_LIMIT_FLAGS,
        ...volumeFlags,
        ...entrypointFlags,
        // 一次性构建/迁移作业是 CPU 大头,同样挂低权重 slice(2026-09-08)。
        ...workloadCgroupFlags(),
        `-w ${this.shellQuote(containerWorkDir)}`,
        envFlag,
        `--label cds.managed=true`,
        `--label cds.type=job`,
        `--label cds.instance=${computeCdsInstanceId(this.config.repoRoot)}`,
        `--label cds.project.id=${entry.projectId || 'default'}`,
        `--label cds.branch.id=${entry.id}`,
        `--label cds.profile.id=${profile.id}`,
      ];
      const jobTail = [this.shellQuote(jobImage), `sh -c ${this.shellQuote(sourceWorkspaceCommand(runtimeStoragePlan, command))}`];
      const timeoutMs = context.timeoutMs ?? profile.buildTimeout ?? 600_000;

      context.assertCurrent?.(`runProfileCommand before docker-run ${profile.id}`);
      let result: ExecResult;
      const attachSharedBeforeStart = netPlan.connectNetworks.length > 0 || acceptedStoragePlan.mounts.some(m => m.kind === 'volume');
      if (!attachSharedBeforeStart) {
        // 未隔离：保持原 `docker run --rm` 一次性语义（零回归）。
        const runCmd = ['docker run --rm', `--network ${netPlan.runNetwork}`, ...jobSpec, ...jobTail].join(' ');
        result = await shell.exec(runCmd, { timeout: timeoutMs });
      } else {
        // 隔离：create(分支网) → connect(共享 infra 网) → start → wait → logs → rm。让 job 同时可达兄弟 app
        // （分支网别名）与共享 infra（mysql/redis）。不能用 `docker run --rm`（单网、退出即删，无从 connect
        // 第二张网 / 取 exitCode）。connect 失败抛错（与 app 同口径，infra 不可达的 job 没意义）。
        const jobName = `cds-job-${entry.id}-${profile.id}-${randomBytes(6).toString('hex')}`;
        let createdId: string | undefined;
        try {
          const createCmd = ['docker create', `--name ${this.shellQuote(jobName)}`, `--network ${netPlan.runNetwork}`, ...jobSpec, ...jobTail].join(' ');
          const createRes = await shell.exec(createCmd, { timeout: timeoutMs });
          if (createRes.exitCode !== 0) {
            result = createRes;
          } else {
            const acknowledgedId = createRes.stdout.trim();
            if (!/^[a-f0-9]{64}$/.test(acknowledgedId)) throw new UnsafeDeploymentStorageError(profile.id, 'storage-container-identity-unknown');
            createdId = acknowledgedId;
            await this.inspectCreatedStorageContainer(shell, acknowledgedId, jobName, jobImage, runtimeStoragePlan);
            for (const sharedNet of netPlan.connectNetworks) {
              await this.connectContainerToSharedNetwork(acknowledgedId, sharedNet, {
                projectId: entry.projectId, branchId: entry.id, profileId: profile.id,
                requestId: context.requestId ?? undefined, operationId: context.operationId ?? undefined, assertCurrent: context.assertCurrent,
              });
            }
            await this.inspectCreatedStorageContainer(shell, acknowledgedId, jobName, jobImage, runtimeStoragePlan);
            const startRes = await shell.exec(`docker start ${acknowledgedId}`, { timeout: timeoutMs });
            if (startRes.exitCode !== 0) {
              result = startRes;
            } else {
              // 阻塞到容器退出取退出码，再取日志（合并到 stdout 供展示，与 docker run 捕获等价）。
              const waitRes = await shell.exec(`docker wait ${acknowledgedId}`, { timeout: timeoutMs });
              const parsedExit = parseInt((waitRes.stdout || '').trim(), 10);
              const logsRes = await shell.exec(`docker logs ${acknowledgedId}`, { timeout: timeoutMs });
              result = {
                stdout: logsRes.stdout,
                stderr: logsRes.stderr,
                exitCode: Number.isFinite(parsedExit) ? parsedExit : (waitRes.exitCode || 1),
              };
            }
          }
        } finally {
          if (createdId) await this.cleanupTemporaryContainer(createdId, entry, profile.id);
        }
      }

      this.recordContainerEvent({
        severity: result.exitCode === 0 ? 'info' : 'error',
        source: 'cds-container-service',
        action: result.exitCode === 0 ? 'profile.job.completed' : 'profile.job.failed',
        message: `profile command ${result.exitCode === 0 ? 'completed' : 'failed'} for ${profile.id}`,
        projectId: entry.projectId,
        branchId: entry.id,
        profileId: profile.id,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        command: {
          name: attachSharedBeforeStart ? 'docker create+start (job, isolated)' : 'docker run --rm',
          exitCode: result.exitCode,
          stdoutPreview: result.stdout,
          stderrPreview: result.stderr,
        },
        details: {
          image: profile.dockerImage,
          network: netPlan.runNetwork,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
        },
      });
      onOutput?.(combinedOutput(result));
      return result;
    } finally {
      this.removeEnvFile(envFilePath);
    }
  }

  /** Confirm container liveness before handing off to any startup signal and port-level readiness checks. */
  private async waitForContainerAlive(
    containerName: string,
    onOutput?: (chunk: string) => void,
    options: {
      assertCurrent?: (step: string) => void;
      pinnedHttp?: { id: string; intervalMs: number };
    } = {},
  ): Promise<string | undefined> {
    const required = 3;
    const pinned = options.pinnedHttp;
    const format = '{{.State.Status}}|{{.State.ExitCode}}' + (pinned ? '|{{.Id}}|{{.State.StartedAt}}|{{.RestartCount}}' : '');
    let generation: string | undefined;
    let running = 0;
    // A pinned HTTP service can be sampled as soon as Docker acknowledges startup. Leave
    // a bounded allowance for a restart to establish a fresh sequence on one process.
    const maxAttempts = 2 * required;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!pinned || attempt > 0) await new Promise(r => setTimeout(r, pinned?.intervalMs ?? 2000));
      options.assertCurrent?.('before container liveness check');
      // Queue/transport uncertainty gets bounded retries in the deployment-check lane.
      // Exhausting them reports an unconfirmed observation and cannot promote a candidate.
      const inspect = await execDeploymentCheck(this.shell,
        `docker inspect --format="${format}" ${containerName}`, { timeout: 5000 }, options.assertCurrent);
      options.assertCurrent?.('after container liveness check');
      if (inspect.exitCode !== 0) throw new Error(`容器 "${containerName}" 已消失`);
      const [status, exitCode, id, startedAt, restartCount] = inspect.stdout.trim().split('|');
      if (pinned && id !== pinned.id) throw new Error(`容器 "${containerName}" 身份已改变，无法确认本次启动`);
      if (status === 'running') {
        if (pinned) {
          if (!Number.isFinite(Date.parse(startedAt)) || !/^\d+$/.test(restartCount)) {
            throw new Error(`容器 "${containerName}" 的启动时间或重启次数未确认`);
          }
          const observed = `${startedAt}|${restartCount}`;
          if (generation !== observed) running = 0;
          generation = observed;
        }
        running++;
        onOutput?.(`── 存活检查 ${running}/${required}: 容器运行中 ──\n`);
        if (running === required) return generation;
      } else if (status === 'exited' || status === 'dead') {
        const logs = await this.getLogs(pinned?.id || containerName, 30).catch(() => '（容器日志暂时没有查到）');
        throw new Error(`容器 "${containerName}" 启动后退出 (exit code: ${exitCode}):\n${logs}`);
      } else {
        running = 0;
        onOutput?.(`── 容器状态: ${status}, 等待中... ──\n`);
      }
    }
    throw new Error(`容器 "${containerName}" 未连续通过 ${required} 次存活检查`);
  }

  /**
   * Phase 2 alternative: Watch container logs for a startup signal string.
   * Monitors docker logs in real-time; resolves true when the signal appears,
   * false on timeout. More reliable than HTTP probes for services that print
   * a known banner on successful startup.
   */
  async waitForStartupSignal(
    containerName: string,
    signal: string,
    onOutput?: (chunk: string) => void,
    timeoutSeconds = 300,
  ): Promise<boolean> {
    const scope = this.runtimePhaseOwners.get(containerName);
    const releaseMemory = deploymentPhaseBudget.captureMemoryRelease(containerName, scope?.owner);
    let handedOff = false;
    try {
      scope?.check?.();
      const ready = await this.waitForStartupSignalUnbudgeted(containerName, signal, onOutput, timeoutSeconds);
      scope?.check?.();
      if (ready) releaseMemory();
      // 只有成功才向后续HTTP阶段交接资格，失败结束时也不能删除同名新持有者。
      handedOff = ready;
      return ready;
    } finally {
      if (!handedOff && this.runtimePhaseOwners.get(containerName) === scope) this.runtimePhaseOwners.delete(containerName);
    }
  }

  private async waitForStartupSignalUnbudgeted(
    containerName: string,
    signal: string,
    onOutput?: (chunk: string) => void,
    timeoutSeconds = 300,
  ): Promise<boolean> {
    if (isPreviewInstance()) { onOutput?.(`${previewInstanceBlockedMessage('docker')}\n`); return false; }
    if (this.staticWebLogMessage(containerName) !== undefined) {
      const listening = this.staticSites?.has(containerName) === true;
      onOutput?.(listening ? '── 静态站已建立监听，后续仍须通过实际HTTP就绪探测 ──\n' : '── 静态站当前未运行，无法继续就绪探测 ──\n');
      return listening;
    }
    if (this.startupStreams) {
      // 只保留跨帧匹配所需尾部，不把启动前的大量日志复制到Master。
      if (!signal || signal.length > 64 * 1024) return false;
      const ac = new AbortController();
      let found = false;
      let confirmed = false;
      let tail = '';
      try {
        await this.startupStreams.exec(['docker', 'logs', '-f', containerName].map(shellQuoteArg).join(' '), {
          timeout: Math.max(1, timeoutSeconds * 1000), signal: ac.signal,
          onData: (chunk) => {
            const text = tail + chunk;
            if (text.includes(signal)) { found = true; ac.abort(); }
            tail = signal.length > 1 ? text.slice(-(signal.length - 1)) : '';
          },
        });
        confirmed = true;
      } catch (error) {
        // 只有成功匹配触发且进程组已确认取消的回执能报告就绪。
        confirmed = found && (error as { code?: string }).code === 'cancelled';
      }
      onOutput?.(found && confirmed ? `── 检测到启动信号: "${signal}" OK ──\n` : `── 未确认启动信号: "${signal}"，请查看日志后重试 ──\n`);
      return found && confirmed;
    }
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        child.kill();
        onOutput?.(`── 启动信号超时 (${timeoutSeconds}s)，未检测到: "${signal}" ──\n`);
        resolve(false);
      }, timeoutSeconds * 1000);

      const child = spawn('docker', ['logs', '-f', containerName], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let resolved = false;
      const checkChunk = (data: Buffer) => {
        if (resolved) return;
        const text = data.toString();
        if (text.includes(signal)) {
          resolved = true;
          clearTimeout(timeout);
          child.kill();
          onOutput?.(`── 检测到启动信号: "${signal}" OK ──\n`);
          resolve(true);
        }
      };

      child.stdout?.on('data', checkChunk);
      child.stderr?.on('data', checkChunk);
      child.on('error', () => {
        if (!resolved) { clearTimeout(timeout); resolve(false); }
      });
      child.on('exit', () => {
        if (!resolved) { clearTimeout(timeout); resolve(false); }
      });
    });
  }

  /**
   * Readiness probe — the missing half of the "container alive ≠ app ready"
   * gap that used to produce Cloudflare 502 errors. Runs after
   * `waitForContainerAlive` and before the service is marked `running`:
   *
   *   1. TCP probe on hostPort (connection accepted = listening)
   *   2. Optional HTTP GET on probe.path (status 2xx/3xx = ready)
   *
   * Emits one `onAttempt` callback per probe round so the deploy SSE stream
   * can surface "attempt 3/30, last: connection refused" to the user.
   * Returns true when both checks pass, false on timeout.
   *
   * See `.claude/rules/cds-auto-deploy.md` — users should never face a raw
   * 502 during build/restart windows.
   */
  async waitForReadiness(
    hostPort: number,
    probe: ReadinessProbe | undefined,
    onAttempt?: (info: { attempt: number; max: number; stage: 'tcp' | 'http'; ok: boolean; error?: string }) => void,
    onOutput?: (chunk: string) => void,
    containerName?: string,
  ): Promise<boolean> {
    const scope = containerName ? this.runtimePhaseOwners.get(containerName) : undefined;
    const releaseMemory = containerName ? deploymentPhaseBudget.captureMemoryRelease(containerName, scope?.owner) : undefined;
    try {
      const ready = await deploymentPhaseBudget.run('ready', scope?.owner || {},
        () => this.waitForReadinessUnbudgeted(hostPort, probe, onAttempt, onOutput, containerName), { check: scope?.check });
      if (ready) releaseMemory?.();
      return ready;
    } finally {
      if (containerName && this.runtimePhaseOwners.get(containerName) === scope) this.runtimePhaseOwners.delete(containerName);
    }
  }

  private async waitForReadinessUnbudgeted(
    hostPort: number,
    probe: ReadinessProbe | undefined,
    onAttempt?: (info: { attempt: number; max: number; stage: 'tcp' | 'http'; ok: boolean; error?: string }) => void,
    onOutput?: (chunk: string) => void,
    containerName?: string,
  ): Promise<boolean> {
    const intervalMs = Math.max(1, (probe?.intervalSeconds ?? 2)) * 1000;
    const timeoutMs = Math.max(intervalMs, (probe?.timeoutSeconds ?? 180) * 1000);
    const maxAttempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));

    // 容器活性早退（2026-07-16 队列堵死复盘）：部署期就绪探测下限可达 1200s，
    // 而探测期间调用方还持着全局构建槽——容器早已崩溃却让槽位白等 20 分钟，
    // 是 build-gate 吞吐被拖垮的病理路径之一。传入 containerName 时每 ~5 轮
    // 探测查一次 docker inspect，**连续两次**发现 exited/dead/消失（约 10s
    // 间隔，容忍 restart-policy 抖动）→ 附崩溃日志立即返回 false，秒放槽。
    // 不传 containerName 时行为与旧版完全一致。
    let consecutiveDead = 0;
    const containerGaveUp = async (attempt: number): Promise<boolean> => {
      if (!containerName || attempt % 5 !== 0) return false;
      if (this.staticWebLogMessage(containerName) !== undefined) return !this.staticSites?.has(containerName);
      let inspect: ExecResult;
      try {
        inspect = await this.shell.exec(
          `docker inspect --format="{{.State.Status}}|{{.State.ExitCode}}" ${containerName}`,
          { timeout: 5000, executionLane: 'observation', executionPurpose: 'deployment-check' },
        );
      } catch (error) {
        // 早退只是省时间；这次没查到就继续探测端口，下一轮再查。
        if (isObservationUnknown(error)) return false;
        throw error;
      }
      const gone = inspect.exitCode !== 0;
      const [status, exitCode] = gone ? ['missing', ''] : inspect.stdout.trim().split('|');
      if (gone || status === 'exited' || status === 'dead') {
        consecutiveDead += 1;
        if (consecutiveDead >= 2) {
          const logs = gone ? '' : await this.getLogs(containerName, 30).catch(() => '');
          onOutput?.(`── 容器已退出 (status=${status}${exitCode ? `, exit ${exitCode}` : ''})，提前终止就绪等待 ──\n${logs ? logs + '\n' : ''}`);
          return true;
        }
        onOutput?.(`── 容器状态异常 (${status})，稍后复核（防重启抖动误判）... ──\n`);
      } else {
        consecutiveDead = 0;
      }
      return false;
    };
    // CDS build profiles represent HTTP preview/admin/API services. A bare TCP
    // accept can happen before the framework has finished booting, which marks
    // the branch running while users still get empty replies or 502s. Probe "/"
    // by default; 4xx still means the HTTP server is alive.
    const probePath = probe?.path ?? '/';
    const host = '127.0.0.1';

    // Phase 7 fix(B11,2026-05-01)— noHttp 模式:跳过 HTTP probe,只跑 TCP
    // liveness。给后台 worker / job runner / queue consumer 等不监听 HTTP
    // 的 service 用,杜绝 90 次 ECONNRESET 之后超时的灾难。
    // 触发条件:probe.noHttp === true(由 cds.no-http-readiness label 设置)
    //
    // Bug G fix(2026-05-10)— noHttp:true 不再"立即返回 true",而是 fallback
    // 到 TCP 探测 hostPort(== profile.containerPort 的对外映射)。
    // 之前的实现跳过任何探测,导致 mysql 之类绑定 socket 失败的 service 也被
    // 标 ready,后续连接全部 refused。改成:noHttp=true → 跑 TCP 阶段(不跑 HTTP),
    // TCP accept 通过即 ready。这样:
    //   - 真正的后台 worker(完全不 listen)→ TCP 连不上 → timeout 后报错(预期,
    //     用户应改用 startupSignal 模式)
    //   - 后台带 TCP server(MySQL/Postgres/Redis)→ 端口 accept → ready
    if (probe?.noHttp) {
      onOutput?.(`── 就绪探测: noHttp 模式(跳过 HTTP,仅 TCP 探测 ${host}:${hostPort})──\n`);
      let lastErr = '';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (containerName) this.runtimePhaseOwners.get(containerName)?.check?.();
        const tcp = await this.probeTcp(host, hostPort, Math.min(3000, intervalMs));
        onAttempt?.({ attempt, max: maxAttempts, stage: 'tcp', ok: tcp.ok, error: tcp.error });
        if (tcp.ok) {
          onOutput?.(`── 就绪探测: TCP ${host}:${hostPort} 已就绪 OK (noHttp)──\n`);
          return true;
        }
        lastErr = tcp.error || 'tcp refused';
        onOutput?.(`── 就绪探测 ${attempt}/${maxAttempts}: TCP ${host}:${hostPort} 未就绪 (${lastErr}) ──\n`);
        if (await containerGaveUp(attempt)) return false;
        await new Promise(r => setTimeout(r, intervalMs));
      }
      onOutput?.(`── noHttp 就绪探测超时 (${Math.round(timeoutMs / 1000)}s),最后错误: ${lastErr} ──\n`);
      return false;
    }

    let tcpOk = false;
    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (containerName) this.runtimePhaseOwners.get(containerName)?.check?.();
      if (!tcpOk) {
        const tcp = await this.probeTcp(host, hostPort, Math.min(3000, intervalMs));
        onAttempt?.({ attempt, max: maxAttempts, stage: 'tcp', ok: tcp.ok, error: tcp.error });
        if (!tcp.ok) {
          lastError = tcp.error || 'tcp refused';
          onOutput?.(`── 就绪探测 ${attempt}/${maxAttempts}: TCP ${host}:${hostPort} 未就绪 (${lastError}) ──\n`);
          if (await containerGaveUp(attempt)) return false;
          await new Promise(r => setTimeout(r, intervalMs));
          continue;
        }
        tcpOk = true;
        onOutput?.(`── 就绪探测: TCP ${host}:${hostPort} 已就绪 OK ──\n`);
      }

      const httpRes = await this.probeHttp(host, hostPort, probePath, Math.min(5000, intervalMs));
      onAttempt?.({ attempt, max: maxAttempts, stage: 'http', ok: httpRes.ok, error: httpRes.error });
      if (httpRes.ok) {
        onOutput?.(`── 就绪探测: HTTP ${probePath} 返回 ${httpRes.status} OK ──\n`);
        return true;
      }
      lastError = httpRes.error || `http ${httpRes.status}`;
      onOutput?.(`── 就绪探测 ${attempt}/${maxAttempts}: HTTP ${probePath} (${lastError}) ──\n`);
      if (await containerGaveUp(attempt)) return false;
      await new Promise(r => setTimeout(r, intervalMs));
    }

    onOutput?.(`── 就绪探测超时 (${Math.round(timeoutMs / 1000)}s)，最后错误: ${lastError} ──\n`);
    return false;
  }

  private probeTcp(host: string, port: number, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const done = (ok: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ ok, error });
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false, 'tcp timeout'));
      socket.once('error', (err: NodeJS.ErrnoException) => done(false, err.code || err.message));
      socket.connect(port, host);
    });
  }

  private probeHttp(host: string, port: number, path: string, timeoutMs: number): Promise<{ ok: boolean; status?: number; error?: string }> {
    return new Promise((resolve) => {
      const req = http.request({ host, port, path, method: 'GET', timeout: timeoutMs }, (res) => {
        const status = res.statusCode || 0;
        res.resume();
        // 2xx/3xx = ready; 4xx = route exists but maybe needs auth, still "ready"
        // Only 5xx / no response counts as not ready.
        if (status >= 200 && status < 500) resolve({ ok: true, status });
        else resolve({ ok: false, status, error: `http ${status}` });
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'http timeout' }); });
      req.on('error', (err: NodeJS.ErrnoException) => resolve({ ok: false, error: err.code || err.message }));
      req.end();
    });
  }

  /**
   * Restart an existing container in place via `docker restart` — preserves
   * the container id, volume mounts, and env. Intended for hot-reload paths
   * where the image tag hasn't changed (bind-mounted source, config-only
   * tweak). Returns true on success, false if the container doesn't exist
   * or restart failed (caller should fall back to full rm+run).
   */
  async restartServiceInPlace(
    containerName: string,
    onOutput?: (chunk: string) => void,
    context: Pick<ContainerRemoveContext, 'projectId' | 'branchId' | 'profileId' | 'requestId' | 'operationId' | 'actor' | 'trigger' | 'operation' | 'source' | 'reason' | 'assertCurrent'> & {
      wakeHttp?: WakeHttpConfirmation;
    } = {},
  ): Promise<boolean> {
    const activeStatic = this.staticSites?.inspect(containerName);
    const stoppedStatic = [...this.stoppedStaticSites.values()].find(site => site.runtime.id === containerName || site.runtime.serviceName === containerName);
    const staticSite = activeStatic || stoppedStatic;
    if (staticSite) {
      if (context.operation === 'branch-auto-wake' && (!context.projectId || !context.branchId || !context.profileId
        || staticSite.runtime.projectId !== context.projectId || staticSite.runtime.branchId !== context.branchId
        || staticSite.runtime.profileId !== context.profileId)) return false;
      context.assertCurrent?.('before static preview restart');
      await this.staticWebService().stop(staticSite.runtime.id);
      context.assertCurrent?.('after static preview stop');
      await this.staticWebService().start(staticSite.runtime, staticSite.port);
      try { context.assertCurrent?.('after static preview restart'); }
      catch (error) { await this.staticWebService().stop(staticSite.runtime.id); throw error; }
      this.stoppedStaticSites.delete(staticSite.runtime.id);
      return true;
    }
    // Every later diagnostic helper expects one Docker name or ID. Reject malformed or option-shaped targets.
    if (typeof containerName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerName)) return false;
    const shell = this.qualifiedShell(context.assertCurrent);
    context.assertCurrent?.('before restart identity');
    const waking = context.operation === 'branch-auto-wake';
    const http = waking ? context.wakeHttp : undefined;
    if (http && (!Number.isFinite(http.intervalSeconds) || http.intervalSeconds <= 0)) return false;
    const format = '{"id":{{json .Id}},"managed":{{json (index .Config.Labels "cds.managed")}},"type":{{json (index .Config.Labels "cds.type")}},"project":{{json (index .Config.Labels "cds.project.id")}},"branch":{{json (index .Config.Labels "cds.branch.id")}},"profile":{{json (index .Config.Labels "cds.profile.id")}},"instance":{{json (index .Config.Labels "cds.instance")}}}';
    const inspect = await shell.exec(waking
      ? `docker inspect --type container --format ${this.shellQuote(format)} -- ${this.shellQuote(containerName)}`
      : `docker inspect --format="{{.State.Status}}" ${this.shellQuote(containerName)}`);
    let target = containerName;
    if (waking && inspect.exitCode === 0) {
      // Resolve once, verify the managed service, then restart that immutable container ID only.
      let value;
      try { value = JSON.parse(inspect.stdout); } catch { return false; }
      if (!context.branchId || !context.projectId || !context.profileId || typeof value?.id !== 'string'
          || !/^[a-f0-9]{64}$/.test(value.id) || value.managed !== 'true' || value.type !== 'app'
          || value.instance !== computeCdsInstanceId(this.config.repoRoot)
          || value.project !== context.projectId || value.branch !== context.branchId || value.profile !== context.profileId) return false;
      if (http && (!/^[a-f0-9]{12}(?:[a-f0-9]{52})?$/.test(http.expectedId) || !value.id.startsWith(http.expectedId))) return false;
      target = value.id;
    }
    context.assertCurrent?.('after restart identity');
    if (inspect.exitCode !== 0) {
      onOutput?.(`── 容器 ${containerName} 不存在，无法原地重启 ──\n`);
      this.recordContainerEvent({
        severity: 'warn',
        source: 'cds-container-service',
        action: 'container.restart.missing',
        message: `container ${containerName} missing before docker restart`,
        projectId: context.projectId ?? undefined,
        branchId: context.branchId ?? undefined,
        profileId: context.profileId ?? undefined,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName,
        command: { name: 'docker inspect', exitCode: inspect.exitCode, stdoutPreview: inspect.stdout, stderrPreview: inspect.stderr },
        details: {
          reason: context.reason ?? null,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
          operation: context.operation ?? null,
          source: context.source ?? null,
        },
      });
      return false;
    }
    onOutput?.(`── 原地重启: docker restart ${containerName} ──\n`);
    context.assertCurrent?.('before docker restart');
    let restartIntent: ReturnType<typeof recordContainerLifecycleIntent>;
    let result: Awaited<ReturnType<IShellExecutor['exec']>>;
    try {
      result = await shell.exec(`docker restart -- ${this.shellQuote(target)}`, {
        beforeStart: () => {
          context.assertCurrent?.('restart execution admitted');
          restartIntent = this.noteLifecycleIntent(containerName, 'cds-restart', context.reason || '原地重启现有容器', context);
        },
      });
    } finally {
      if (restartIntent) restartIntent.completedAt = new Date().toISOString();
    }
    context.assertCurrent?.('after docker restart');
    if (result.exitCode !== 0) {
      onOutput?.(`── docker restart 失败: ${combinedOutput(result)} ──\n`);
      const diagnostics = await this.captureContainerDiagnostics(containerName, 200);
      context.assertCurrent?.('after restart failure diagnostics');
      this.recordContainerEvent({
        severity: 'error',
        source: 'cds-container-service',
        action: 'container.restart.failed',
        message: `docker restart failed for ${containerName}`,
        projectId: context.projectId ?? undefined,
        branchId: context.branchId ?? undefined,
        profileId: context.profileId ?? undefined,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName,
        command: { name: 'docker restart', exitCode: result.exitCode, stdoutPreview: result.stdout, stderrPreview: result.stderr },
        inspect: diagnostics.inspect,
        logs: diagnostics.logs,
        error: diagnostics.error,
        details: {
          reason: context.reason ?? null,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
          operation: context.operation ?? null,
          source: context.source ?? null,
        },
      });
      return false;
    }
    try {
      // 有身份回执且随后还会走 HTTP 就绪检查，才从 Docker 应答时开始采样。
      // 三次都要来自同一启动代。未设间隔的唤醒默认每秒观察一次，显式间隔沿用部署规则。
      const pinnedHttp = http
        ? { id: target, intervalMs: Math.min(2, Math.max(1, http.intervalSeconds)) * 1000 } : undefined;
      const generation = await this.waitForContainerAlive(containerName, onOutput, { assertCurrent: context.assertCurrent, pinnedHttp });
      context.assertCurrent?.('after restart liveness');
      if (pinnedHttp && http) {
        if (!generation) throw new Error('无法确认唤醒容器的启动时间');
        http.onConfirmed(async () => {
          context.assertCurrent?.('before wake process verification');
          const check = await execDeploymentCheck(this.shell,
            `docker inspect --format="{{.State.Status}}|{{.Id}}|{{.State.StartedAt}}|{{.RestartCount}}" ${containerName}`,
            { timeout: 5000 }, context.assertCurrent);
          context.assertCurrent?.('after wake process verification');
          return check.exitCode === 0 && check.stdout.trim() === `running|${pinnedHttp.id}|${generation}`;
        });
      }
      const diagnostics = await this.captureContainerDiagnostics(containerName, 80);
      context.assertCurrent?.('after restart diagnostics');
      this.recordContainerEvent({
        severity: 'info',
        source: 'cds-container-service',
        action: 'container.restart.completed',
        message: `docker restart completed for ${containerName}`,
        projectId: context.projectId ?? undefined,
        branchId: context.branchId ?? undefined,
        profileId: context.profileId ?? undefined,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName,
        command: { name: 'docker restart', exitCode: result.exitCode, stdoutPreview: result.stdout, stderrPreview: result.stderr },
        inspect: diagnostics.inspect,
        logs: diagnostics.logs,
        details: {
          reason: context.reason ?? null,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
          operation: context.operation ?? null,
          source: context.source ?? null,
        },
      });
      return true;
    } catch (err) {
      context.assertCurrent?.('after restart liveness failure');
      onOutput?.(`── 重启后容器未存活: ${(err as Error).message} ──\n`);
      const diagnostics = await this.captureContainerDiagnostics(containerName, 300);
      context.assertCurrent?.('after restart early-exit diagnostics');
      this.recordContainerEvent({
        severity: 'error',
        source: 'cds-container-service',
        action: 'container.restart.early-exit',
        message: (err as Error).message,
        projectId: context.projectId ?? undefined,
        branchId: context.branchId ?? undefined,
        profileId: context.profileId ?? undefined,
        requestId: context.requestId ?? undefined,
        operationId: context.operationId ?? undefined,
        containerName,
        inspect: diagnostics.inspect,
        logs: diagnostics.logs,
        error: diagnostics.error || { message: (err as Error).message },
        details: {
          reason: context.reason ?? null,
          actor: context.actor ?? null,
          trigger: context.trigger ?? null,
          operation: context.operation ?? null,
          source: context.source ?? null,
        },
      });
      return false;
    }
  }

  /**
   * 容器停止前往其 PID1 stdout 写一行 [CDS-STOP] 哨兵,让 `docker logs`
   * 末尾留下"这是 CDS 主动停的"证据,与"莫名崩溃"区分。best-effort:
   * 容器无 sh / distroless / exec 失败都静默跳过 —— 判定"正常 vs 异常
   * 停止"的权威源是 CDS 侧的 lastStopSource / 活动日志(见 index.ts
   * runAutoRestartTick),哨兵只是给人查 docker logs 时的肉眼便利。
   */
  private async writeStopSentinel(containerName: string, reason: string, assertCurrent?: (step: string) => void): Promise<void> {
    // 容器名拼进 shell 前硬校验(与 getServiceStats 同款白名单:不符合
    // docker 命名规则的一定不是合法容器名 → 直接放弃写哨兵,reject 比
    // escape 更安全)。
    const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
    if (!validName.test(containerName)) return;
    // reason 仅供人读。白名单保留:ASCII 字母数字/空格/_.:- + CJK 汉字
    // (U+4E00–U+9FA5) + CJK 标点 (U+3000–U+303F:、。「」【】) + 全角符号
    // (U+FF00–U+FFEF:（），：等)。这些区段都不含任何 shell 元字符,**单引号
    // (')、双引号(")、$、反引号、\、; 等一律落在白名单外被剔除** —— 即便
    // 未来调用方乱传也进不了 shell。下面用单引号包裹 line,单引号串里唯一
    // 能破坏引用的字符就是单引号本身,而它已被白名单排除:不再依赖"过滤
    // 引号"来做 shell 转义(Cursor Bugbot #640 加固)。
    const safeReason =
      (reason || 'cds-stop')
        .replace(/[^一-龥　-〿＀-￯a-zA-Z0-9 _.:-]/g, '')
        .slice(0, 120) || 'cds-stop';
    const line = `[CDS-STOP] reason=${safeReason} ts=${new Date().toISOString()}`;
    try {
      await this.qualifiedShell(assertCurrent).exec(
        `docker exec ${containerName} sh -c "echo '${line}' > /proc/1/fd/1 2>/dev/null"`,
        { timeout: 3000, executionLane: 'operation', executionPurpose: 'temporary-cleanup' },
      );
    } catch {
      /* best-effort:哨兵写失败不影响停止,判定走 CDS 账本 */
    }
  }

  /**
   * 停止容器但**保留**它(不 docker rm)。容器进入 exited 状态:
   *  - 不占端口 / CPU / 内存,仅保留可写层与 `docker logs`
   *  - 可被 /restart(docker restart)或 auto-restart(docker start)秒级唤醒
   *  - docker logs 末尾留有 [CDS-STOP] 哨兵 → 与莫名崩溃区分
   * 用于:手动停止 / 调度器降温 / auto-lifecycle / 执行器停止 等"还要回来"
   * 的场景。需要彻底销毁容器(删分支 / reset / 孤儿清理 / force-rebuild)
   * 请改用 remove()。
   */
  async stop(
    containerName: string,
    reason = 'cds-stop',
    // kind 以前不在这个 Pick 里，于是所有停止一律记成通用的 cds-stop：调用方明明知道
    // 自己是主动停、降温省资源还是失败收尾，状态却在这一行被丢掉，下游只能去猜 reason
    // 字符串。能用状态就用状态——调用方表态，不表态才落回 cds-stop。
    context: Pick<ContainerRemoveContext, 'kind' | 'projectId' | 'branchId' | 'profileId' | 'serviceId' | 'requestId' | 'operationId' | 'actor' | 'trigger' | 'operation' | 'source' | 'assertCurrent'> = {},
    // 同组调用在第一个异步操作前冻结全部原预约；普通停止在入队前冻结。
    onStopped: () => unknown | Promise<unknown> = deploymentPhaseBudget.captureMemoryRelease(containerName),
  ): Promise<void> {
    return deploymentPhaseBudget.run('terminal', { projectId: context.projectId || undefined, branchId: context.branchId || undefined,
      profileId: context.profileId || undefined, operationId: context.operationId },
      () => this.stopUnbudgeted(containerName, reason, context, onStopped),
      { check: () => context.assertCurrent?.('terminal stop admission') });
  }

  private async stopUnbudgeted(containerName: string, reason: string, context: Parameters<ContainerService['stop']>[2] = {},
    onStopped: () => unknown | Promise<unknown> = () => undefined): Promise<void> {
    const staticSite = this.staticSites?.inspect(containerName);
    if (staticSite) {
      this.stoppedStaticSites.set(staticSite.runtime.id, { runtime: staticSite.runtime, port: staticSite.port });
      await this.staticSites!.stop(staticSite.runtime.id);
      await onStopped();
      return;
    }
    if (containerName.startsWith('static:') || [...this.stoppedStaticSites.values()].some(site => site.runtime.serviceName === containerName)) { await onStopped(); return; }
    const requestedAt = Date.now();
    const before = await this.captureContainerDiagnostics(containerName, 80);
    this.recordContainerEvent({
      severity: 'info',
      source: 'cds-container-service',
      action: 'container.stop.requested',
      message: `CDS requested docker stop for ${containerName}: ${reason}`,
      projectId: context.projectId ?? undefined,
      branchId: context.branchId ?? undefined,
      profileId: context.profileId ?? undefined,
      serviceId: context.serviceId ?? undefined,
      requestId: context.requestId ?? undefined,
      operationId: context.operationId ?? undefined,
      containerName,
      inspect: before.inspect,
      logs: before.logs,
      details: {
        reason,
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
        operation: context.operation ?? null,
        source: context.source ?? null,
      },
    });
    context.assertCurrent?.('before stop sentinel');
    await this.writeStopSentinel(containerName, reason, context.assertCurrent);
    context.assertCurrent?.('after stop sentinel');
    this.noteLifecycleIntent(containerName, context.kind ?? 'cds-stop', reason, {
      projectId: context.projectId ?? null,
      branchId: context.branchId ?? null,
      profileId: context.profileId ?? null,
      serviceId: context.serviceId ?? null,
      requestId: context.requestId ?? null,
      operationId: context.operationId ?? null,
      actor: context.actor ?? null,
      trigger: context.trigger ?? null,
      operation: context.operation ?? null,
      source: context.source ?? null,
    });
    context.assertCurrent?.('before docker stop');
    const result = await this.qualifiedShell(context.assertCurrent).exec(`docker stop ${containerName}`,
      { executionLane: 'operation', executionPurpose: 'temporary-cleanup' });
    const after = await this.captureContainerDiagnostics(containerName, 120);
    const state = after.inspect?.state as Record<string, unknown> | undefined;
    const confirmed = state?.running === false
      || (state?.running !== true && (result.exitCode === 0 || isDockerNoSuchContainer(result)));
    this.recordContainerEvent({
      severity: !confirmed ? 'error' : state?.exitCode === 137 ? 'warn' : 'info',
      source: 'cds-container-service',
      action: confirmed ? 'container.stop.completed' : 'container.stop.failed',
      message: confirmed ? `docker stop completed for ${containerName}: ${reason}` : `docker stop not confirmed for ${containerName}: ${reason}`,
      projectId: context.projectId ?? undefined,
      branchId: context.branchId ?? undefined,
      profileId: context.profileId ?? undefined,
      serviceId: context.serviceId ?? undefined,
      requestId: context.requestId ?? undefined,
      operationId: context.operationId ?? undefined,
      containerName,
      status: typeof state?.status === 'string' ? state.status : undefined,
      exitCode: Number.isFinite(Number(state?.exitCode)) ? Number(state?.exitCode) : undefined,
      oomKilled: typeof state?.oomKilled === 'boolean' ? state.oomKilled : undefined,
      command: { name: 'docker stop', exitCode: result.exitCode, stdoutPreview: result.stdout, stderrPreview: result.stderr },
      inspect: after.inspect,
      logs: after.logs,
      error: after.error,
      details: {
        reason,
        elapsedMs: Date.now() - requestedAt,
        shutdownOutcome: !confirmed ? 'unconfirmed' : state?.exitCode === 137 ? 'forced-exit' : 'stopped',
        dataIntegrity: 'unverified',
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
        operation: context.operation ?? null,
        source: context.source ?? null,
      },
    });
    if (!confirmed) throw new ContainerStopUnconfirmedError(typeof state?.running === 'boolean' ? state.running : undefined);
    await onStopped();
  }

  /**
   * 彻底销毁容器:docker stop + docker rm,容器与其 docker logs 一并消失。
   * 仅用于明确"销毁"语义的路径(删除分支 / 重置 / 孤儿清理 /
   * force-rebuild / janitor 回收)。停止后还想唤醒请用 stop()。
   * (这是 2026-05 重构前 stop() 的原始行为,改名以显式暴露"删"的语义。)
   */
  // 清理“损坏”服务不是普通停服。清单只能选出候选，实际删除必须核实实例、
  // 项目和旧容器身份。只用不可变 ID 执行非强制 rm，让 Docker 兜住并发启动。
  private async removeStoppedApp(containerName: string, context: ContainerRemoveContext): Promise<void> {
    const saved = context.stoppedApp!;
    const fail = (reason: StoppedAppCleanupError['reason'] = 'identity_unconfirmed') => new StoppedAppCleanupError(reason);
    if (!context.projectId || !context.branchId || !context.profileId || !context.assertCurrent) throw fail();
    const check = context.assertCurrent;
    check('before stopped service inspection');
    if (this.staticSites?.has(containerName)) throw fail('state_unconfirmed');
    if (saved.runtimeKind === 'static' || containerName.startsWith('static:') || saved.staticWeb) {
      const runtime = saved.staticWeb;
      if (!runtime || runtime.id !== saved.containerId || runtime.serviceName !== containerName
        || runtime.projectId !== context.projectId || runtime.branchId !== context.branchId
        || runtime.profileId !== context.profileId || this.staticSites?.has(runtime.id)) throw fail();
      const tracked = this.stoppedStaticSites.get(runtime.id);
      if (!tracked || tracked.runtime.serviceName !== runtime.serviceName || tracked.runtime.projectId !== runtime.projectId
        || tracked.runtime.branchId !== runtime.branchId || tracked.runtime.profileId !== runtime.profileId) throw fail();
      check('before stopped static artifact discard');
      await this.staticWebService().discard(tracked.runtime);
      check('after stopped static artifact discard');
      if (this.staticSites?.has(runtime.id) || this.stoppedStaticSites.get(runtime.id) !== tracked) throw fail();
      this.stoppedStaticSites.delete(runtime.id);
      return;
    }
    const validId = (id: string) => /^[a-f0-9]{64}$/.test(id);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(containerName)
      || (saved.containerId && !validId(saved.containerId)) || (saved.creationIssued && !saved.containerId)) throw fail();
    const shell = this.qualifiedShell(check);
    const releaseMemory = deploymentPhaseBudget.captureMemoryRelease(containerName);
    const format = '{"id":{{json .Id}},"name":{{json .Name}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"status":{{json .State.Status}},"managed":{{json (index .Config.Labels "cds.managed")}},"type":{{json (index .Config.Labels "cds.type")}},"project":{{json (index .Config.Labels "cds.project.id")}},"branch":{{json (index .Config.Labels "cds.branch.id")}},"profile":{{json (index .Config.Labels "cds.profile.id")}},"instance":{{json (index .Config.Labels "cds.instance")}}}';
    const inspect = async (target: string): Promise<string | null> => {
      const result = await shell.exec(`docker inspect --type container --format ${this.shellQuote(format)} -- ${this.shellQuote(target)}`,
        { executionLane: 'observation', timeout: 5000 });
      check('after stopped service inspection');
      if (result.exitCode !== 0) {
        const missing = /^(?:error(?::| response from daemon:)\s*)?no such (?:container|object):\s*([^\s]+)$/i.exec(result.stderr.trim());
        if (result.exitCode === 1 && ['', '[]'].includes(result.stdout.trim()) && missing?.[1] === target) return null;
        throw fail('inspect_unavailable');
      }
      let value;
      try { value = JSON.parse(result.stdout); } catch { throw fail('inspect_unavailable'); }
      if (!value || typeof value.id !== 'string' || !validId(value.id) || value.name !== '/' + containerName
        || (saved.containerId && saved.containerId !== value.id)
        || value.instance !== computeCdsInstanceId(this.config.repoRoot) || value.type !== 'app' || value.managed !== 'true'
        || value.project !== context.projectId || value.branch !== context.branchId || value.profile !== context.profileId) throw fail();
      if (value.running !== false || value.restarting !== false || !['exited', 'dead'].includes(value.status)) {
        throw fail('state_unconfirmed');
      }
      return value.id;
    };
    const id = await inspect(containerName);
    if (id) {
      check('before stopped service removal');
      const result = await shell.exec('docker rm ' + id, {
        executionLane: 'operation', executionPurpose: 'temporary-cleanup', timeout: 10000,
      });
      check('after stopped service removal');
      if (result.exitCode !== 0 && !(result.exitCode === 1 && !result.stdout.trim()
        && result.stderr.trim() === 'Error response from daemon: No such container: ' + id)) throw fail('removal_unconfirmed');
      if (await inspect(containerName)) throw fail('absence_unconfirmed');
    }
    const expected = id || saved.containerId;
    if (expected && await inspect(expected)) throw fail('absence_unconfirmed');
    check('after stopped service absence confirmed');
    releaseMemory();
  }

  async remove(containerName: string, context: ContainerRemoveContext = {}): Promise<void> {
    if (context.stoppedApp) {
      return deploymentPhaseBudget.run('cleanup', { projectId: context.projectId || undefined,
        branchId: context.branchId || undefined, profileId: context.profileId || undefined,
        operationId: context.operationId, operationGeneration: context.operationGeneration },
      () => this.removeStoppedApp(containerName, context), { check: () => context.assertCurrent?.('stopped cleanup admission') });
    }
    if (this.staticSites?.has(containerName) || containerName.startsWith('static:')
      || [...this.stoppedStaticSites.values()].some(site => site.runtime.serviceName === containerName)) {
      context.assertCurrent?.('before static site removal');
      const runtime = this.staticSites?.inspect(containerName)?.runtime
        || [...this.stoppedStaticSites.values()].find(site => site.runtime.id === containerName || site.runtime.serviceName === containerName)?.runtime;
      await context.beforeRemove?.();
      context.assertCurrent?.('after static site removal prerequisite');
      await this.staticSites?.stop(containerName);
      context.assertCurrent?.('after static site stop');
      await context.beforeRemove?.();
      context.assertCurrent?.('before static site artifact discard');
      if (runtime) await this.staticWebService().discard(runtime);
      for (const [id, site] of this.stoppedStaticSites) if (id === containerName || site.runtime.serviceName === containerName) this.stoppedStaticSites.delete(id);
      return;
    }
    const terminal = ['branch-delete', 'executor-delete-branch', 'build-profile-delete', 'cleanup-stopped'].includes(context.operation || '');
    return deploymentPhaseBudget.run(terminal ? 'terminal' : 'cleanup', { projectId: context.projectId || undefined, branchId: context.branchId || undefined,
      profileId: context.profileId || undefined, operationId: context.operationId, operationGeneration: context.operationGeneration },
      () => this.removeUnbudgeted(containerName, context), { check: () => context.assertCurrent?.('cleanup phase admission') });
  }

  private async removeUnbudgeted(containerName: string, context: ContainerRemoveContext): Promise<void> {
    const releaseMemory = deploymentPhaseBudget.captureMemoryRelease(containerName);
    const shell = this.qualifiedShell(context.assertCurrent);
    context.assertCurrent?.('before-remove-diagnostics');
    if (context.beforeRemove) {
      await context.beforeRemove();
      context.assertCurrent?.('after cleanup prerequisite');
    }
    context.onProgress?.('admitted');
    const reason = context.reason || 'CDS 显式 remove 调用触发容器销毁';
    const kind = context.kind || 'cds-remove';
    const before = await this.captureContainerDiagnostics(containerName, 300);
    context.assertCurrent?.('after-remove-diagnostics');
    context.onProgress?.('diagnostics-returned');
    this.recordContainerEvent({
      severity: 'warn',
      source: 'cds-container-service',
      action: 'container.remove.requested',
      message: `CDS requested docker stop/rm for ${containerName}`,
      projectId: context.projectId ?? undefined,
      branchId: context.branchId ?? undefined,
      profileId: context.profileId ?? undefined,
      serviceId: context.serviceId ?? undefined,
      requestId: context.requestId ?? undefined,
      operationId: context.operationId ?? undefined,
      containerName,
      inspect: before.inspect,
      logs: before.logs,
      error: before.error,
      details: {
        reason,
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
        operation: context.operation ?? null,
        source: context.source ?? null,
        ...(context.details ? { context: context.details } : {}),
      },
    });
    this.noteLifecycleIntent(containerName, kind, reason, context);
    const dispatch = async (step: 'stop' | 'rm') => {
      if (context.beforeRemove) {
        await context.beforeRemove();
        context.assertCurrent?.(`cleanup ${step} prerequisite`);
      }
      const required = context.requiredRunningContainerId;
      if (required && !/^[a-f0-9]{64}$/.test(required)) throw new ContainerRemovalPrerequisiteError();
      // 与破坏命令处于同一执行槽，不能在排队前读一次存活后沿用。
      const guard = required ? `if [ "$(docker inspect --format '{{.Id}} {{.State.Running}}' ${this.shellQuote(required)} 2>/dev/null)" != ${this.shellQuote(`${required} true`)} ]; then printf '%s\\n' 'CDS_OLD_RUNTIME_UNAVAILABLE' >&2; exit 125; fi; ` : '';
      const result = await shell.exec(`${guard}docker ${step} ${containerName}`, {
        executionLane: 'operation', executionPurpose: 'temporary-cleanup', beforeStart: () => {
          context.assertCurrent?.(`cleanup ${step} dispatch`);
          context.onProgress?.(step);
        },
      });
      if (required && result.exitCode === 125 && result.stderr.trim() === 'CDS_OLD_RUNTIME_UNAVAILABLE') throw new ContainerRemovalPrerequisiteError();
      return result;
    };
    const stopResult = await dispatch('stop');
    context.assertCurrent?.('after cleanup stop return');
    context.onProgress?.('stop-returned');
    const rmResult = await dispatch('rm');
    const completion = classifyRemoveCompletion(rmResult);
    if (completion.severity !== 'error') releaseMemory();
    this.recordContainerEvent({
      severity: completion.severity,
      source: 'cds-container-service',
      action: 'container.remove.completed',
      message: completion.status === 'already-absent'
        ? `docker rm skipped for ${containerName}: container already absent`
        : `docker rm completed for ${containerName}`,
      projectId: context.projectId ?? undefined,
      branchId: context.branchId ?? undefined,
      profileId: context.profileId ?? undefined,
      serviceId: context.serviceId ?? undefined,
      requestId: context.requestId ?? undefined,
      operationId: context.operationId ?? undefined,
      containerName,
      command: {
        name: 'docker stop && docker rm',
        exitCode: rmResult.exitCode,
        stdoutPreview: `${stopResult.stdout || ''}${rmResult.stdout || ''}`,
        stderrPreview: `${stopResult.stderr || ''}${rmResult.stderr || ''}`,
      },
      details: {
        reason,
        removeStatus: completion.status,
        actor: context.actor ?? null,
        trigger: context.trigger ?? null,
        operation: context.operation ?? null,
        source: context.source ?? null,
      },
    });
    context.assertCurrent?.('after cleanup rm return');
    context.onProgress?.('rm-returned');
  }

  async isRunning(containerName: string): Promise<boolean> {
    if (this.staticSites?.has(containerName)) return true;
    if (containerName.startsWith('static:') || [...this.stoppedStaticSites.values()].some(site => site.runtime.serviceName === containerName)) return false;
    const result = await this.shell.exec(
      `docker inspect --format="{{.State.Running}}" ${containerName}`,
      { timeout: 5000, executionLane: 'observation' },
    );
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  }

  /**
   * Batch variant of `isRunning` — returns the **set of running container
   * names** in a single `docker ps` call. Use this when you need to test
   * many containers at once (e.g. reconciling N branches × M services in
   * `GET /branches`); it replaces N×M sequential `docker inspect` round
   * trips (each ~50–150 ms) with one call that completes in a few hundred
   * ms regardless of project size.
   *
   * Returns an empty set if the docker daemon is unreachable; callers
   * should treat that as "no containers running" (the same outcome
   * `isRunning` would converge to after each per-name probe failed).
   */
  async getRunningContainerNames(): Promise<Set<string>> {
    return (await this.getRunningContainerNamesSnapshot()) ?? new Set<string>();
  }

  getRunningStaticServiceNames(): Set<string> {
    return new Set(this.staticSites?.names() || []);
  }

  /** Application liveness includes static listeners; physical container accounting remains Docker-only. */
  async getRunningServiceNames(): Promise<Set<string>> {
    const names = await this.getRunningContainerNames();
    for (const name of this.staticSites?.names() || []) names.add(name);
    return names;
  }

  /**
   * 与 getRunningContainerNames 相同的单次运行态采样，但保留 Docker 不可读的 unknown。
   * 健康检查必须区分“确认没有运行”和“根本没读到”，不能把探测失败伪装成空集合。
   */
  async getRunningOwnershipHints() {
    const result = await this.shell.exec('docker ps --format ' + this.shellQuote(ownershipFormat),
      { timeout: 5000, executionLane: 'observation' });
    return result.exitCode === 0 ? parseOwnershipHints(result.stdout) : null;
  }

  async getRunningContainerNamesSnapshot(): Promise<Set<string> | null> {
    const result = await this.shell.exec(`docker ps --format "{{.Names}}"`, { timeout: 5000, executionLane: 'observation' });
    if (result.exitCode !== 0) return null;
    return new Set(
      result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
  }

  /** Read only the target branch's container metadata; never inspect volume contents or env. */
  async assertBranchStoppedForIsolation(entry: BranchEntry, excluded: readonly string[]): Promise<void> {
    const format = '{{.State}}|{{.Label "cds.profile.id"}}';
    const result = await this.shell.exec(`docker ps -a --filter "label=cds.managed=true" --filter ${this.shellQuote('label=cds.branch.id=' + entry.id)} --format ${this.shellQuote(format)}`,
      { timeout: 5000, executionLane: 'observation' });
    if (result.exitCode !== 0) throw new Error('无法确认容器运行状态，请先对账');
    for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
      const [status, profileId, extra] = line.split('|');
      if (!profileId || extra !== undefined || status !== 'exited' || excluded.includes(profileId)) {
        throw new Error('本分支仍有运行、未知或被排除服务的保留容器，请先对账');
      }
    }
    const listeners = new Set(this.staticSites?.names() || []);
    if (Object.values(entry.services || {}).some(s => serviceRuntimeRefs(s).some(r => listeners.has(r.containerName)))) {
      throw new Error('本分支仍有静态服务运行，请先停止并对账');
    }
  }

  /**
   * 批量取一组容器的 `docker stats --no-stream` 瞬时值(2026-05-04 Phase B)。
   *
   * docker stats 单次往返 ~300-800ms(取决于容器数量和 docker daemon 负载),
   * 比 N 次 docker inspect 快得多。`--no-stream` 让 docker 只输出一次就退出,
   * 不进入持续 streaming 模式;`--format` 用 `\t` 分隔保证解析稳定。
   *
   * 容器名传空数组时调 `docker stats --all` 会拉所有容器(开销高),所以这里
   * 显式 return 空 map 短路。
   *
   * 返回:`Map<containerName, ContainerStats>`,容器不存在 / 已停止时缺席。
   */
  async getServiceStats(containerNames: string[]): Promise<Map<string, ContainerStats>> {
    const out = new Map<string, ContainerStats>();
    if (containerNames.length === 0) return out;

    // 容器名拼进 shell 命令前必须做 hard validation(Bugbot PR #524 第四轮反馈)。
    // 之前用 JSON.stringify 是错的:JSON 双引号并不是 shell-safe escaping —
    // 双引号串里 `$(...)` / 反引号 / `$VAR` 仍会被 shell 展开成命令注入。
    // Docker 容器名的字符集严格限制为 [a-zA-Z0-9][a-zA-Z0-9_.-]*,任何不符合
    // 的名字一定不是合法容器名 → 直接拒绝(reject 比 escape 更安全:不需要
    // 信任任何 escape 函数实现的正确性)。
    const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
    const safeNames = containerNames.filter((n) => validName.test(n) && !this.staticSites?.has(n)
      && ![...this.stoppedStaticSites.values()].some(site => site.runtime.serviceName === n));
    if (safeNames.length === 0) return out;
    // \t 分隔字段,后续 JS split('\t') 解析。每行一条容器。
    // 字段顺序固定不能改 — 解析按 index 取值。
    // safeNames 已通过白名单 regex,不含任何 shell 元字符,直接拼接安全。
    // {{.ID}} 排在末尾：容器 ID 在**同名重建**时会变，是判断「换了个容器」的唯一可靠信号。
    // 累计计数器只在新值比旧值小的时候才暴露重建，新容器抢先跑量时差值仍为正，
    // 就会记出一个巨大的假速率尖峰（Codex P2，核对属实）。
    const cmd = `docker stats --no-stream --format "{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.MemPerc}}\\t{{.NetIO}}\\t{{.BlockIO}}\\t{{.PIDs}}\\t{{.ID}}" ${safeNames.join(' ')}`;
    const result = await this.shell.exec(cmd, { timeout: 5000, executionLane: 'observation' });
    if (result.exitCode !== 0) {
      // 容器全停 / 名字全错时 docker stats 返回非 0,但 stderr 一般是
      // "No such container",这种情况返回空 map 让调用方静默降级。
      return out;
    }

    for (const line of result.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split('\t');
      // 宽容到 7 段：ID 是 2026-09-02 新加的最后一段，缺了就退回「只靠计数器变小
      // 判重建」的旧行为。硬要求 8 段的话，任何一次拿不到 ID 都会让整批指标静默消失
      // ——那比漏判一次重建严重得多。
      if (parts.length < 7) continue;
      const [name, cpuPerc, memUsage, memPerc, netIO, blockIO, pids] = parts;
      const id = parts[7] ?? '';
      out.set(name, {
        name,
        id,
        cpuPercent: parseFloatSafe(cpuPerc.replace('%', '')),
        memUsedBytes: parseDockerSize((memUsage.split('/')[0] || '').trim()),
        memLimitBytes: parseDockerSize((memUsage.split('/')[1] || '').trim()),
        memPercent: parseFloatSafe(memPerc.replace('%', '')),
        netRxBytes: parseDockerSize((netIO.split('/')[0] || '').trim()),
        netTxBytes: parseDockerSize((netIO.split('/')[1] || '').trim()),
        blockReadBytes: parseDockerSize((blockIO.split('/')[0] || '').trim()),
        blockWriteBytes: parseDockerSize((blockIO.split('/')[1] || '').trim()),
        pids: parseFloatSafe(pids),
        pidsKnown: /^\d+$/.test(pids.trim()),
      });
    }
    return out;
  }

  private staticWebLogMessage(containerName: string): string | undefined {
    const staticSite = this.staticSites?.inspect(containerName);
    if (staticSite) return `静态文件预览运行中；产物提交 ${staticSite.runtime.revision}，无独立前端容器。`;
    if ([...this.stoppedStaticSites.values()].some(site => site.runtime.serviceName === containerName)) return '静态文件预览当前未运行。';
    if (containerName.startsWith('static:')) return '静态文件预览当前未运行。';
    return undefined;
  }

  async getLogs(containerName: string, tail = 500, onFailure?: (error: ContainerLogReadError) => Promise<void>): Promise<string> {
    const staticMessage = this.staticWebLogMessage(containerName);
    if (staticMessage !== undefined) return staticMessage;
    // Keep the same simple Docker argument used by startup diagnostics. Validate
    // the complete token and count before composing any observation command.
    if (typeof containerName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName) ||
        !Number.isSafeInteger(tail) || tail < 0) {
      throw new ContainerLogReadError('unavailable');
    }
    // Docker can read a stopped container's log directly. Inspecting first adds
    // a shell round trip and lets an observation failure masquerade as removal.
    const started = Date.now();
    const fail = async (result?: ExecResult, cause?: unknown): Promise<never> => {
      const observation = logFailureEvidence(started, result, cause);
      const missing = result?.exitCode === 1 && typeof result.stdout === 'string' && !result.stdout.trim() &&
        typeof result.stderr === 'string' && result.stderr.trim() === 'Error response from daemon: No such container: ' + containerName;
      const error = new ContainerLogReadError(missing ? 'missing' : 'unavailable', observation);
      if (onFailure) await onFailure(error);
      else this.serverEventLogStore?.record({ category: 'container', severity: 'warn', source: 'container-logs',
        action: missing ? 'container.logs.missing' : 'container.logs.unavailable', message: error.message,
        containerName, details: { observation, tail } });
      // Observation retries depend on the typed cause and its queued/running clock.
      if (cause instanceof ObservationExecutionError) throw cause;
      throw error;
    };
    let result: ExecResult;
    try {
      result = await this.shell.exec(`docker logs --timestamps --tail ${tail} ${containerName}`,
        { timeout: LOG_OBSERVATION_TIMEOUT_MS, executionLane: 'observation' });
    } catch (error) { return fail(undefined, error); }
    if (result.exitCode !== 0) return fail(result);
    return combinedOutput(result);
  }

  /**
   * Stream container logs via `docker logs -f`. Returns an AbortController
   * to stop the stream. Calls onData with each chunk, onClose when done.
   */
  streamLogs(
    containerName: string,
    onData: (chunk: string) => boolean | void,
    onClose: (result?: ContainerLogStreamEnd) => void,
    tail = 200,
    scope = '',
  ): AbortController {
    const ac = new AbortController();
    const staticMessage = this.staticWebLogMessage(containerName);
    if (staticMessage !== undefined) {
      queueMicrotask(() => {
        if (ac.signal.aborted) return;
        onData(`${staticMessage}\n`);
        onClose({ reason: 'closed' });
      });
      return ac;
    }
    if (isPreviewInstance()) {
      queueMicrotask(() => {
        if (ac.signal.aborted) return;
        onData(`${previewInstanceBlockedMessage('docker')}\n`);
        onClose({ reason: 'unavailable' });
      });
      return ac;
    }
    if (this.logStreams) return this.logStreams.subscribe(containerName, onData, onClose, tail, scope);
    queueMicrotask(() => { if (!ac.signal.aborted) onClose({ reason: 'unavailable' }); });
    return ac;
  }

  async getEnv(containerName: string): Promise<string> {
    if (this.staticWebLogMessage(containerName) !== undefined) return '# 静态文件预览没有独立容器环境变量；运行配置沿用原构建配置。\n';
    // Use docker inspect instead of docker exec to support stopped containers
    const result = await this.shell.exec(
      `docker inspect ${containerName} --format='{{range .Config.Env}}{{println .}}{{end}}'`,
    );
    if (result.exitCode !== 0) {
      throw new Error('获取容器环境变量失败，请核实容器状态。');
    }
    // Runtime-only migration credentials must not leave through the container inspector.
    return result.stdout.replace(/^(DatabaseMigration__(?:ConnectionString|Redis))=.*$/gim, '$1=***');
  }

  // ── Container labels & discovery ──

  /**
   * Docker labels applied to all CDS-managed app containers.
   * 2026-05-28 起新增 `cds.project.id` 用于跨项目隔离与按项目过滤清理。
   */
  private appLabels(projectId: string, branchId: string, profileId: string, network: string): string {
    return [
      '--label cds.managed=true',
      '--label cds.type=app',
      // 实例身份:同宿主多 CDS master 时收割器据此互不触碰(Codex P1)
      `--label cds.instance=${computeCdsInstanceId(this.config.repoRoot)}`,
      `--label cds.project.id=${projectId || '_unknown'}`,
      `--label cds.branch.id=${branchId}`,
      `--label cds.profile.id=${profileId}`,
      `--label cds.network=${network}`,
    ].join(' ');
  }

  /**
   * Docker labels applied to all CDS-managed infra containers.
   * 2026-05-28 起新增 `cds.project.id`(老 legacy infra 用 `_legacy`)。
   */
  private infraLabels(service: InfraService, network: string): string {
    return [
      '--label cds.managed=true',
      '--label cds.type=infra',
      // 保护标记（2026-07-27 宕机复盘 P2）：infra 容器装的是项目数据（mongo/mysql/
      // redis…），误删代价远高于应用容器——事故当天 CDS 自己的状态库就是被人工
      // `docker container prune` 连带删掉的。运维手册的安全清理命令据此排除它们：
      // `docker container prune --filter "label!=cds.protected=true"`。
      '--label cds.protected=true',
      `--label cds.instance=${computeCdsInstanceId(this.config.repoRoot)}`,
      `--label cds.project.id=${service.projectId || '_legacy'}`,
      `--label cds.service.id=${service.id}`,
      `--label cds.network=${network}`,
    ].join(' ');
  }

  /**
   * Start an infrastructure service container.
   * Uses Docker named volumes for persistence and labels for discovery.
   *
   * customEnv (2026-05-01 Phase 1):用项目级 customEnv 展开 service.env
   * 里的 ${VAR} 引用,保证 mongo/mysql 等 infra 容器拿到的 USER/PASSWORD
   * 是真实值而不是字面量。调用方应该从 stateService.getCustomEnv(projectId)
   * 取并传入。为兼容老调用方,customEnv 可省略 → 走原行为(env 里有
   * ${VAR} 字面量,容器拿到空值)。
   */
  async startInfraService(
    service: InfraService,
    customEnv?: Record<string, string>,
  ): Promise<void> {
    const storageAdmission = this.admittedInfraStorage.get(service);
    service = structuredClone(service);
    if (customEnv) customEnv = {...customEnv};
    let storageRecreationError: UnsafeDeploymentStorageError | undefined;
    let acceptedStoragePlan: DeploymentStoragePlan | undefined;
    let storageReuseInspect: ExecResult | undefined;
    let storageReuseId: string | undefined;
    const identityQuery = `docker inspect --format='{{json .Id}}|{{json .State.Status}}|{{json .Name}}' ${this.shellQuote(service.containerName)}`;
    const acceptExistingIdentity = (result: ExecResult): ExecResult => {
      try {
        const fields = result.stdout.trim().split('|').map(x => JSON.parse(x));
        if (fields.length !== 3 || !/^[a-f0-9]{64}$/.test(fields[0]) || fields[2] !== '/' + service.containerName || !['running','exited','created'].includes(fields[1])) throw new Error();
        if (storageAdmission?.originalContainerId && fields[0] !== storageAdmission.originalContainerId) throw new Error();
        storageReuseId = fields[0];
        return {...result, stdout: fields[1]};
      } catch { throw new UnsafeDeploymentStorageError(service.id, 'storage-original-container-unknown'); }
    };
    try {
      if (storageAdmission?.originalContainerId) throw new UnsafeDeploymentStorageError(service.id, 'storage-original-only-no-recreation');
      assertInfraStorageBoundary(service, this.config); acceptedStoragePlan = infraStoragePlan(service, this.config);
    }
    catch (error) {
      if (!(error instanceof UnsafeDeploymentStorageError)) throw error;
      storageRecreationError = error;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(service.containerName)) throw error;
      const original = await execDeploymentCheck(this.shell, identityQuery, {});
      if (original.exitCode !== 0) throw error;
      storageReuseInspect = acceptExistingIdentity(original);
    }
    if (storageAdmission && !storageAdmission.originalContainerId && (!acceptedStoragePlan || storageAdmission.planDigest !== acceptedStoragePlan.digest || storageAdmission.imageReference !== service.dockerImage)) throw new UnsafeDeploymentStorageError(service.id, 'storage-admission-changed');
    if (acceptedStoragePlan) await this.inspectAcceptedStorage(this.qualifiedShell(), acceptedStoragePlan);
    const network = this.getNetworkForProject(service.projectId);
    await this.ensureNetwork(network);

    // 认证是基础设施启动协议的一部分，必须在任何复用、唤醒或新建分支之前校验。
    // 若把门禁放在 docker run 前面，已存在容器就能借由 early return 绕过策略。
    //
    // 判定分两档（2026-08-18）：**新建一律强制，门禁上线前的存量库限期放行**。
    // 混成一档的代价当天就付过了——门禁上线后平台立刻停摆，五个项目十几个存量库
    // 全部起不来，连主分支预览都部署失败，而那些库本身活得好好的。
    // 「不许再造新的」是纪律，「立刻停掉已有的」是停机，不该是同一个判定。
    const resolvedEnv = customEnv
      ? resolveEnvTemplates(service.env, customEnv)
      : service.env;
    const resolvedCommandRaw = resolveCommandTemplate(service.command, customEnv);
    const resolvedEntrypoint = resolveCommandTemplate(service.entrypoint, customEnv);
    // MySQL 连接上限兜底：CDS 把 N 个分支复用到同一台库，扇出是 CDS 造的，
    // 默认值就该由 CDS 给。只在项目没显式声明时补，判据见 infra-connection-defaults.ts。
    const mysqlDefaults = applyMysqlConnectionDefaults({
      dockerImage: service.dockerImage,
      command: resolvedCommandRaw,
      entrypoint: resolvedEntrypoint,
    });
    const resolvedCommand = mysqlDefaults.command;
    // 复用既有容器时要比对的「目标上限」是**想要多少**，不是「这次注没注入」。
    // 用 mysqlDefaults.injected 当目标值会漏掉一整类：service 命令已显式声明 1000 时
    // injected 为 null（already-declared），审计整个跳过，而复用的旧容器可能还停在 300
    // （Codex 在 PR #1454 的 P2）。所以从解析后的命令里取声明值，没有才用注入值。
    // 三个来源按优先级取：命令里声明的值 > 本次注入的值 > 配置的默认值。
    // 最后那个兜底不能少：命令形态不安全（例如启动被包了一层 shell）时，
    // applyMysqlConnectionDefaults 会有意跳过注入并返回 null，解析器也取不到值——
    // 于是目标值成了 null，两条复用路径的审计双双直接早退，容器**既没拿到默认值、
    // 也没有任何告警**，静默停在出厂默认（Codex 在 PR #1454 的 P2）。
    // 逃生阀（CDS_MYSQL_MAX_CONNECTIONS=0/off）仍然优先：它返回 null，此处也就不告警。
    const desiredMysqlMaxConnections = isMysqlFamilyImage(service.dockerImage)
      ? (parseDeclaredMaxConnections(resolvedCommand)
        ?? mysqlDefaults.injected
        ?? resolveConfiguredMysqlMaxConnections())
      : null;
    // 注意：这里只是**算出**要注入的命令，还没生效。下面的幂等启动分三档，
    // 只有 `docker run` 那一档真的用 resolvedCommand；running 直接复用、
    // stopped 走 docker start，两者都沿用容器**创建时**的命令。
    // 所以「已注入」的事件必须发在 docker run 那一档，复用档要如实报「尚未生效」。
    // 在这里无条件发事件是 predicate-and-wiring-discipline 形状 8：
    // 把一份不生效的声明当成了生效的证据（Codex 在 PR #1453 的 P1）。
    const authDecision = evaluateInfraAuthentication({
      dockerImage: service.dockerImage,
      id: service.id,
      name: service.name,
      basePresetId: service.basePresetId,
      containerName: service.containerName,
      containerPort: service.containerPort,
      env: resolvedEnv,
      command: resolvedCommand,
      entrypoint: resolvedEntrypoint,
      createdAt: service.createdAt,
    }, { graceUntil: process.env.CDS_INFRA_AUTH_GRACE_UNTIL || null });
    if (!authDecision.allowed) {
      throw new Error(authDecision.reason || '基础设施认证门禁拒绝启动');
    }
    if (authDecision.exemption) {
      // 靠豁免放行必须留痕：一个没人看见的豁免，和把门禁删掉没有区别。
      // 临近到期升 error，好让「该做迁移了」这件事从日志里长出来。
      this.recordContainerEvent({
        severity: authDecision.exemption.urgent ? 'error' : 'warn',
        source: 'infra-auth-policy',
        action: 'infra.auth.legacy-exemption',
        message: authDecision.exemption.message,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        status: authDecision.exemption.urgent ? 'error' : 'warn',
      });
    }

    // 幂等启动（2026-05-05 修 P0 bug）
    //
    // 历史行为：直接 `docker rm -f ${name}` 然后 `docker run` 重建。这条路径
    // 在 deploy 流程触发时会**杀掉用户正在共享使用的 mongo / redis 等
    // long-lived infra 容器**——所有连接被 kill、SSE/WebSocket 断、用户在
    // 用的页面瞬间 502。同时还会偶发 race-condition：rm 完成前 docker run
    // 已经发起 → "container name already in use" → deploy 整体 fail。
    //
    // 修法：分三档处理已存在的同名容器：
    //   - running    → noop 复用（共享语义。不删不停不重建，连接不断）
    //   - stopped    → docker start 唤醒（保留 volume / 端口绑定 / 网络配置）
    //   - 不存在     → docker run 创建（首次启动）
    //   - 唤醒失败   → fallback rm-f + run（image 升级或 cmdline 改变时）
    //
    // 配合用户的设计意图："默认共享数据库"——deploy 跑到这里时，如果共享
    // mongo 已经在跑，本函数立刻返回，零副作用。
    //
    // 关于配置漂移（Bugbot Review 2026-05-06 Medium 8cf58fe4 提出）
    //
    // docker start 用的是容器**创建时**的 image / env / port / volume / health。
    // 如果运维通过 admin UI 改了 InfraService 定义（升级 image，改 env，
    // 加 volume），这里的 idempotent reuse 路径**不会**应用新定义 —— 这是
    // 故意的，符合"共享 infra 是 long-lived，配置变更走专门动作"的语义。
    //
    // 让配置变更生效的正确姿势：
    //   POST /api/infra/:id/restart 或 stopInfraService + startInfraService
    //   组合 —— 前者会 `docker stop && docker rm`，下次 startInfraService 看不
    //   到容器走 docker run 新 config 重建。
    //
    // 如果未来要做"自动检测 config drift 触发 rebuild"，建议方案：
    //   - 创建容器时打 label `cds.config.fingerprint=<sha256(image+ports+volumes)>`
    //   - 这里 inspect labels 比对 fingerprint，不一致 → rm + run；一致 → start
    //   - env 不进 fingerprint（频繁变 + 用户不期待杀连接）
    // 暂未实现 —— 当前共享 mongo/redis 实战中 image 几乎不变，drift 风险低。
    // Bugbot 2026-05-06 cd577195:service.containerName 直接拼进
    // child_process.exec 会让 shell metacharacters 改变命令行为。
    // Docker 容器名规范是 [a-zA-Z0-9][a-zA-Z0-9_.-]+,完全 alnum/dot/dash,
    // 这里加 defense-in-depth 守门拒绝异常值。
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(service.containerName)) {
      throw new Error(`Infra service container name 含非法字符: ${JSON.stringify(service.containerName).slice(0, 80)}`);
    }
    const observed = storageReuseInspect || await execDeploymentCheck(this.shell, identityQuery, {});
    const inspect = storageReuseInspect || (observed.exitCode === 0 ? acceptExistingIdentity(observed) : observed);
    if (inspect.exitCode !== 0) {
      const missing = ['Error: No such object: ', 'Error: no such object: ', 'error: no such object: ', 'Error response from daemon: No such container: '].map(prefix => prefix + service.containerName);
      if (inspect.exitCode !== 1 || !['', '[]'].includes(inspect.stdout.trim()) || !missing.includes(inspect.stderr.trim())) throw new UnsafeDeploymentStorageError(service.id, 'storage-original-container-unknown');
    }
    // Bug D-residual fix(2026-05-10):reuse / wake 路径都需要保证 infra 容器
    // 在 network 上同时拥有"长名 + 短别名",否则 profile 容器内 getent hosts
    // mysql 仍 NXDOMAIN。这里和 docker run 路径走同一份 alias 列表。
    const desiredAliases = computeProfileAliases(
      service.id,
      this.getProjectMarkers(service.projectId),
    );
    if (inspect.exitCode === 0) {
      const dockerStatus = inspect.stdout.trim() as 'created'|'exited'|'running';
      // A prior failed create is not evidence of admission. Recheck the entire
      // exact runtime on every typed-storage reuse, including after a restart.
      if (acceptedStoragePlan?.mounts.some(m=>m.kind==='volume')) {
        const imageId=await resolveStorageImage(this.shell,storageAdmission?.imageId || service.dockerImage,acceptedStoragePlan,!storageAdmission, this.registryCredentials);
        await this.inspectCreatedStorageContainer(this.shell,storageReuseId!,service.containerName,imageId,acceptedStoragePlan,dockerStatus);
      } else if (!acceptedStoragePlan && dockerStatus==='created') {
        throw new UnsafeDeploymentStorageError(service.id,'storage-original-created-unadmitted');
      }
      if (dockerStatus === 'running') {
        // 已经在跑 —— 共享复用，不动它
        // Bug C fix(2026-05-10):reused 路径必须确保 infra 连到当前 project
        // network。场景:project network 被重建(deploy 流程 / project 重建)后,
        // 老 infra 容器仍连在老 network 上,profile 容器解析 nacos/redis 拿到
        // NXDOMAIN。这里 best-effort connect → 已连返回非零(已存在)幂等可忽略。
        await this.ensureInfraOnNetwork(storageReuseId!, desiredAliases, network);
        await this.auditInfraLogLimit(service);
        // 复用既有容器不改启动命令：如实报告连接上限还没生效，别让上面算出的
        // resolvedCommand 冒充「已应用」。
        await this.auditMysqlConnectionLimit(service, desiredMysqlMaxConnections);
        this.recordContainerEvent({
          severity: 'info',
          source: 'cds-container-service',
          action: 'infra.reuse-running',
          message: `infra container already running: ${service.containerName}`,
          projectId: service.projectId,
          serviceId: service.id,
          containerName: service.containerName,
          status: dockerStatus,
          details: { image: service.dockerImage, hostPort: service.hostPort, containerPort: service.containerPort, network },
        });
        return;
      }
      // 存在但 stopped/exited/created —— 用 docker start 唤醒
      const startResult = await this.shell.exec(`docker start ${storageReuseId!}`);
      if (startResult.exitCode === 0) {
        // 同样:wake 后保证 network attach
        await this.ensureInfraOnNetwork(storageReuseId!, desiredAliases, network);
        await this.auditInfraLogLimit(service);
        // docker start 沿用容器创建时的命令，同上：如实报告尚未生效。
        await this.auditMysqlConnectionLimit(service, desiredMysqlMaxConnections);
        const diagnostics = await this.captureContainerDiagnostics(service.containerName, 120);
        this.recordContainerEvent({
          severity: 'info',
          source: 'cds-container-service',
          action: 'infra.start-existing.completed',
          message: `docker start completed for infra ${service.containerName}`,
          projectId: service.projectId,
          serviceId: service.id,
          containerName: service.containerName,
          command: { name: 'docker start', exitCode: startResult.exitCode, stdoutPreview: startResult.stdout, stderrPreview: startResult.stderr },
          inspect: diagnostics.inspect,
          logs: diagnostics.logs,
        });
        return;
      }
      if (storageRecreationError) throw storageRecreationError;
      if (!acceptedStoragePlan) throw new UnsafeDeploymentStorageError(service.id, 'storage-contract-required');
      const fixed = await resolveStorageImage(this.shell, storageAdmission?.imageId || service.dockerImage, acceptedStoragePlan, !storageAdmission, this.registryCredentials);
      await this.inspectAcceptedStorage(this.shell, acceptedStoragePlan);
      service.dockerImage = fixed;
      // 唤醒失败（image 升级 / 命令行变了）—— fallback：删了重建
      const diagnostics = await this.captureContainerDiagnostics(service.containerName, 200);
      this.recordContainerEvent({
        severity: 'warn',
        source: 'cds-container-service',
        action: 'infra.start-existing.failed',
        message: `docker start failed for infra ${service.containerName}; fallback to rm/run`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        command: { name: 'docker start', exitCode: startResult.exitCode, stdoutPreview: startResult.stdout, stderrPreview: startResult.stderr },
        inspect: diagnostics.inspect,
        logs: diagnostics.logs,
      });
      this.noteLifecycleIntent(service.containerName, 'cds-infra-recreate', 'infra docker start 失败后删除重建');
      const rmResult = await this.shell.exec(`docker rm -f ${storageReuseId!}`);
      this.recordContainerEvent({
        severity: rmResult.exitCode === 0 ? 'warn' : 'error',
        source: 'cds-container-service',
        action: 'infra.fallback-rm',
        message: `fallback docker rm -f for infra ${service.containerName}`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        command: { name: 'docker rm -f', exitCode: rmResult.exitCode, stdoutPreview: rmResult.stdout, stderrPreview: rmResult.stderr },
      });
    }

    if (!acceptedStoragePlan) throw storageRecreationError || new UnsafeDeploymentStorageError(service.id, 'storage-contract-required');
    service.dockerImage = await resolveStorageImage(this.shell, storageAdmission?.imageId || service.dockerImage, acceptedStoragePlan, !storageAdmission, this.registryCredentials);
    await this.inspectAcceptedStorage(this.shell, acceptedStoragePlan);
    const volumeFlags = renderStoragePlan(acceptedStoragePlan);

    // 展开 ${VAR} 引用(2026-05-01 Phase 1):用 customEnv 作 lookup
    // 表先把 service.env 里的 ${MONGO_USER} / ${MONGO_PASSWORD} 等
    // 替换成真实值。customEnv 缺失时跳过(老行为)。
    // Build env flags
    const envFlags = Object.entries(resolvedEnv).map(
      ([k, v]) => `-e "${k}=${v}"`,
    );

    // Health check flags
    const healthFlags: string[] = [];
    if (service.healthCheck) {
      healthFlags.push(
        `--health-cmd="${service.healthCheck.command.replace(/"/g, '\\"')}"`,
        `--health-interval=${service.healthCheck.interval}s`,
        `--health-retries=${service.healthCheck.retries}`,
        `--health-start-period=10s`,
      );
    }

    // Phase 7 fix(B15,2026-05-01)— 加 --network-alias <service.id>。
    // CDS 容器名是 cds-infra-<projectSlug>-<id>(全局唯一),docker network DNS
    // 默认只能解析全名。但 cds-compose 里其它 service 用短名(如 db / mysql /
    // redis)做 host 引用 → DNS 解析失败 → nc 报 "bad address 'db'"。
    // --network-alias 给 container 在 network 里再加一个短名,DNS 就能解析。
    //
    // Bug D-residual fix(2026-05-10):service.id 在多项目场景下经常是
    // `<short>-<projectIdSlug>`(如 `mysql-mdimp` / `redis-mdimp`),profile
    // 容器内代码却用裸短名(`mysql` / `redis` / `nacos`)做 host 引用 ——
    // getent hosts mysql 还是 NXDOMAIN。复用 computeProfileAliases 的同款
    // 启发式:剥掉看起来像 project marker 的尾段,再注册一个短别名。
    //   - mysql-mdimp + project mdimp → 加 --network-alias mysql
    //   - mysql       + project mdimp → 不加(已是短名)
    //   - mysql-other + project mdimp → 不加(尾段不像本项目 marker)
    const aliasFlags = computeProfileAliases(
      service.id,
      this.getProjectMarkers(service.projectId),
    ).map((a) => `--network-alias ${a}`);

    // 2026-05-28 灾难修复:
    //   1) yaml 的 `command:` / `entrypoint:` 必须传给 docker run,否则容器
    //      用 image 默认 ENTRYPOINT,minio/elasticsearch 这类需要子命令的
    //      image 会立刻 exit 0 → unless-stopped 无限重启拖垮整个 host
    //   2) `--restart` 默认从 unless-stopped 改成 on-failure:3,避免烂配
    //      置一直 churn;可在 yaml 用 restart: 字段覆盖
    //   3) image 之后跟 cmd suffix,顺序符合 docker run [OPTIONS] IMAGE [COMMAND]
    // 2026-05-28 Bugbot Medium 修复:数组形态的 entrypoint,docker `--entrypoint`
    // 只接 executable,余下元素必须 prepend 到 cmd 才会生效。
    // 例:entrypoint: ["python3","-m","http.server"] →
    //   --entrypoint python3  ... image  -m http.server
    // 2026-05-29 灾难修复:之前 service.env 走了 resolveEnvTemplates 但 command /
    // entrypoint 没走 — yaml 里 `command: redis-server --requirepass ${CDS_REDIS_PASSWORD}`
    // 透传到 child_process.exec,host shell 找不到 CDS_REDIS_PASSWORD(那是项目
    // 级 customEnv,不是 systemd CDS 进程 env)→ 展开成空 → redis 启动看到
    // `--requirepass ` 缺值,FATAL CONFIG ERROR 无限重启。把 command/entrypoint
    // 也过一遍同一份 customEnv 模板替换,根治。
    const explicitCmdParts = resolvedCommand === undefined
      ? []
      : Array.isArray(resolvedCommand)
        ? resolvedCommand.map((c) => this.shellQuote(String(c)))
        : [String(resolvedCommand)]; // string 形态 yaml 中通常是 shell 语法,不再 quote
    let entrypointFlag = '';
    let entrypointExtraArgs: string[] = [];
    if (resolvedEntrypoint !== undefined) {
      if (Array.isArray(resolvedEntrypoint)) {
        const [head, ...rest] = resolvedEntrypoint;
        entrypointFlag = `--entrypoint ${this.shellQuote(String(head ?? ''))}`;
        entrypointExtraArgs = rest.map((r) => this.shellQuote(String(r)));
      } else {
        entrypointFlag = `--entrypoint ${this.shellQuote(String(resolvedEntrypoint))}`;
      }
    }
    const cmdParts = [...entrypointExtraArgs, ...explicitCmdParts];
    // Codex review(PR #684, P1 安全):restartPolicy 会被原样拼进经 shell 执行的
    // docker run 字符串。新增的 POST /api/infra 把 body.restartPolicy 落库、yaml 的
    // restart: 也会进来 —— 若值是 `no; touch /tmp/pwn` 之类,shell 会在 host 上执行
    // 注入的后缀。这里按 Docker 合法 restart 策略白名单校验(no / always /
    // unless-stopped / on-failure[:N]),非法值一律回落默认,杜绝命令注入。
    const restartPolicy = sanitizeDockerRestartPolicy(service.restartPolicy);

    const requiresStorageCreate = acceptedStoragePlan.mounts.some(m => m.kind === 'volume');
    const cmd = [
      requiresStorageCreate ? 'docker create' : 'docker run -d',
      `--name ${service.containerName}`,
      `--network ${network}`,
      ...aliasFlags,
      // 端口发布地址（见 services/infra-publish.ts）：默认只绑 docker 网桥地址
      // + 回环，不再 `-p <port>:<port>` 裸绑全部网卡。裸绑等于把 Mongo / Redis /
      // MySQL 数据面直接挂公网，而且宿主防火墙挡不住——DNAT 之后走 FORWARD，
      // 不经 INPUT 链。
      ...buildInfraPublishFlags(service.hostPort, service.containerPort, this.infraPublishHosts()),
      ...volumeFlags,
      ...envFlags,
      ...healthFlags,
      // 同上：基础设施容器同样受日志限额约束（2026-07-27 复盘 P1）
      ...DOCKER_LOG_LIMIT_FLAGS,
      // Mongo recommends 64000 open files. A daemon's inherited 1024 can exhaust
      // both connection and WiredTiger handles. Only new containers receive this;
      // existing databases keep the earlier reuse/start paths without recreation.
      ...(detectInfraKind(service.dockerImage, service) === 'mongo' ? ['--ulimit nofile=64000:64000'] : []),
      // 共享 infra 也是托管工作负载,一并挂低权重 slice(2026-09-08)。
      ...workloadCgroupFlags(),
      ...(entrypointFlag ? [entrypointFlag] : []),
      this.infraLabels(service, network),
      `--restart ${restartPolicy}`,
      this.shellQuote(service.dockerImage),
      ...cmdParts,
    ].filter(Boolean).join(' ');

    let result = await this.shell.exec(cmd);
    if (result.exitCode === 0 && requiresStorageCreate) {
      const createdId = result.stdout.trim();
      if (!/^[a-f0-9]{64}$/.test(createdId)) throw new UnsafeDeploymentStorageError(service.id, 'storage-container-identity-unknown');
      await this.inspectCreatedStorageContainer(this.shell, createdId, service.containerName, service.dockerImage, acceptedStoragePlan);
      result = await this.shell.exec(`docker start ${createdId}`);
    }
    if (result.exitCode !== 0) {
      this.recordContainerEvent({
        severity: 'error',
        source: 'cds-container-service',
        action: 'infra.run.failed',
        message: `docker run failed for infra ${service.containerName}`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        command: { name: 'docker run', exitCode: result.exitCode, stdoutPreview: result.stdout, stderrPreview: result.stderr },
        details: { image: service.dockerImage, hostPort: service.hostPort, containerPort: service.containerPort, network },
      });
      throw new Error(
        `启动基础设施服务 "${service.containerName}" 失败:\n${combinedOutput(result)}`
        + infraPublishBindHint(combinedOutput(result), this.infraPublishHosts()),
      );
    }
    if (mysqlDefaults.injected !== null) {
      // 只有走到这里（真的 docker run 建了容器）注入才生效，事件才说得出口。
      this.recordContainerEvent({
        severity: 'info',
        source: 'infra-connection-defaults',
        action: 'infra.mysql.max-connections-defaulted',
        message: `${service.containerName}: 未声明连接上限，新建容器时按 CDS 分支扇出注入 --max-connections=${mysqlDefaults.injected}`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
      });
    } else if (
      mysqlDefaults.skippedReason === 'unsafe-command-shape'
      && desiredMysqlMaxConnections !== null
    ) {
      // 新建容器但没注入成：命令形态不安全（启动被包了一层 shell、或有自定义 entrypoint），
      // 追加参数会变成那层 shell 的参数而不是数据库的，所以有意跳过。
      //
      // 但**跳过必须留痕**。两条复用路径的审计只管已存在的容器，新建这一条走不到它们；
      // 不在这里说一声，一台新库就静默停在出厂默认，没人知道它没拿到该有的上限
      // ——正是本 PR 在修的那个「既没生效也没告警」（Codex 在 PR #1455 的 P2）。
      // desiredMysqlMaxConnections 为 null 时不报：那是逃生阀关了本功能，本就不该有期待。
      this.recordContainerEvent({
        severity: 'warn',
        source: 'infra-connection-defaults',
        action: 'infra.mysql.max-connections-skipped',
        message: `${service.containerName}: 启动命令的形态不安全（包了 shell 或自定义 entrypoint），CDS 无法安全追加 --max-connections=${desiredMysqlMaxConnections}，新容器以镜像默认上限运行。要拿到该上限，请在服务定义里显式声明它。`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        status: 'warn',
      });
    }
    this.recordContainerEvent({
      severity: 'info',
      source: 'cds-container-service',
      action: 'infra.run.started',
      message: `docker run started infra ${service.containerName}`,
      projectId: service.projectId,
      serviceId: service.id,
      containerName: service.containerName,
      command: { name: 'docker run', exitCode: result.exitCode, stdoutPreview: result.stdout, stderrPreview: result.stderr },
      details: { image: service.dockerImage, hostPort: service.hostPort, containerPort: service.containerPort, network },
    });
  }

  /**
   * Stop and remove an infrastructure service container.
   *
   * `intentKind` 决定停机原因怎么讲给人听：'cds-infra-stop' 是「停了就停了，不会自己回来」，
   * 'cds-infra-recreate'（默认）是「重建流程的前半段，新容器随后就起」。两者共用一个值时，
   * 停止 / 删除路径会告诉用户等一个永远不来的新容器（Codex P2）。
   */
  async stopInfraService(
    containerName: string,
    intentKind: 'cds-infra-stop' | 'cds-infra-remove' | 'cds-infra-recreate' = 'cds-infra-recreate',
  ): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) throw new ContainerStopUnconfirmedError(undefined);
    if (intentKind === 'cds-infra-stop') {
      // A stop must preserve the original container: legacy storage may only wake
      // this existing runtime and has no authority to recreate its historical data.
      const format = '{{json .Id}}|{{json .Name}}|{{json .State.Running}}|{{json .State.Pid}}|{{json .State.Status}}';
      const read = async (target: string) => {
        const result = await this.shell.exec(`docker inspect --format=${this.shellQuote(format)} ${this.shellQuote(target)}`,
          { timeout: 5000, executionLane: 'observation' });
        try {
          if (result.exitCode !== 0) throw new Error();
          const fields = result.stdout.trim().split('|').map(value => JSON.parse(value));
          if (fields.length !== 5 || typeof fields[0] !== 'string' || !/^[a-f0-9]{64}$/.test(fields[0])
            || fields[1] !== '/' + containerName || typeof fields[2] !== 'boolean'
            || !Number.isSafeInteger(fields[3]) || fields[3] < 0
            || !['running', 'exited', 'created'].includes(fields[4])) throw new Error();
          return { id: fields[0] as string, running: fields[2] as boolean, pid: fields[3] as number };
        } catch { throw new ContainerStopUnconfirmedError(undefined); }
      };
      const original = await read(containerName);
      this.noteLifecycleIntent(containerName, intentKind, 'infra 停止并保留原容器与数据');
      if (original.running) {
        const result = await this.shell.exec(`docker stop ${original.id}`);
        if (result.exitCode !== 0) throw new ContainerStopUnconfirmedError(undefined);
      }
      const after = await read(original.id);
      if (after.id !== original.id || after.running || after.pid !== 0) throw new ContainerStopUnconfirmedError(after.running);
      this.recordContainerEvent({ severity: 'info', source: 'cds-container-service', action: 'infra.stop.completed',
        message: 'infra original container is cold and retained', containerName,
        details: { containerId: original.id, retained: true } });
      return;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) throw new ContainerStopUnconfirmedError(undefined);
    const identity=await this.shell.exec(`docker inspect --format='{{json .Id}}|{{json .Name}}' ${this.shellQuote(containerName)}`,{timeout:5000,executionLane:'observation'});
    const missing=['Error: No such object: ','Error: no such object: ','error: no such object: ','Error response from daemon: No such container: '].map(prefix=>prefix+containerName);
    if (identity.exitCode===1 && ['', '[]'].includes(identity.stdout.trim()) && missing.includes(identity.stderr.trim())) return;
    let removalId:string;
    try {const fields=identity.stdout.trim().split('|').map(x=>JSON.parse(x));
      if(identity.exitCode!==0 || fields.length!==2 || !/^[a-f0-9]{64}$/.test(fields[0]) || fields[1]!=='/'+containerName)throw new Error();
      removalId=fields[0];
    } catch {throw new ContainerStopUnconfirmedError(undefined);}
    const before = await this.captureContainerDiagnostics(containerName, 300);
    this.recordContainerEvent({
      severity: 'warn',
      source: 'cds-container-service',
      action: 'infra.remove.requested',
      message: `CDS requested infra stop/rm for ${containerName}`,
      containerName,
      inspect: before.inspect,
      logs: before.logs,
      error: before.error,
    });
    const INFRA_REASON: Record<typeof intentKind, string> = {
      'cds-infra-remove': 'infra 删除（容器与登记一起删）',
      'cds-infra-recreate': 'infra stop/rm 后重建',
    };
    this.noteLifecycleIntent(containerName, intentKind, INFRA_REASON[intentKind]);
    const stopResult = await this.shell.exec(`docker stop ${removalId}`);
    if (stopResult.exitCode !== 0) throw new ContainerStopUnconfirmedError(undefined);
    const rmResult = await this.shell.exec(`docker rm ${removalId}`);
    if (rmResult.exitCode !== 0) throw new Error('infra_container_remove_unconfirmed');
    this.recordContainerEvent({
      severity: rmResult.exitCode === 0 ? 'info' : 'error',
      source: 'cds-container-service',
      action: 'infra.remove.completed',
      message: `docker rm completed for infra ${containerName}`,
      containerName,
      command: {
        name: 'docker stop && docker rm',
        exitCode: rmResult.exitCode,
        stdoutPreview: `${stopResult.stdout || ''}${rmResult.stdout || ''}`,
        stderrPreview: `${stopResult.stderr || ''}${rmResult.stderr || ''}`,
      },
    });
  }

  /**
   * 2026-05-29 显式删除 named volumes(仅 resync"含数据卷重装"路径调用)。
   * 普通 stop/rm **不删** volume(数据保留是默认契约)。这个方法是用户在
   * 弹窗里显式勾选"是否删数据卷"后才走。bind mount(type=bind)跳过。
   * 返回每个 volume 的删除结果,失败不抛(volume 可能被其他容器占用)。
   */
  async removeNamedVolumes(volumeNames: string[]): Promise<Array<{ name: string; ok: boolean; error?: string }>> {
    const results: Array<{ name: string; ok: boolean; error?: string }> = [];
    for (const name of volumeNames) {
      if (!name || !name.trim()) continue;
      const r = await this.shell.exec(`docker volume rm ${this.shellQuote(name)}`);
      const ok = r.exitCode === 0;
      results.push({ name, ok, ...(ok ? {} : { error: (r.stderr || '').slice(0, 200) }) });
      this.recordContainerEvent({
        severity: ok ? 'warn' : 'error',
        source: 'cds-container-service',
        action: 'infra.volume.remove',
        message: `docker volume rm ${name} — ${ok ? 'ok' : 'failed'}`,
        command: { name: 'docker volume rm', exitCode: r.exitCode, stdoutPreview: r.stdout, stderrPreview: r.stderr },
      });
    }
    return results;
  }

  /**
   * Discover CDS-managed infra containers by Docker labels.
   * Returns a map of service.id → container status.
   *
   * Week 4.9 多项目网络隔离：以前 filter 里硬编码了
   * `cds.network=${this.config.dockerNetwork}`,在每个项目独立 network 后会
   * 漏掉跨项目容器。现改为只 filter `cds.managed=true` + `cds.type=infra`,
   * 让发现逻辑覆盖所有 network。状态机仍按 service.id 关联到 state.json
   * 里的 InfraService（已携带 projectId）,不会跨项目串数据。
   */
  /**
   * Map key 是 **container name**(全局唯一),不是 svc.id。
   *
   * 历史版本 key 用 cds.service.id,但 service.id 在跨项目场景下不唯一
   * (project A 和 B 都可能有 svc.id='mongodb'),Map.set 会互相覆盖,
   * 导致 reconcile / deploy infra 检查拿到错的容器。Phase 2 修复:
   * key 改为 cds-infra-{slug}-{id} 这种 docker container name 格式。
   *
   * caller 在用 svc 查 actual 状态时,应用 svc.containerName 当 key。
   */
  async discoverInfraContainers(): Promise<Map<string, { running: boolean; containerName: string; serviceId: string }>> {
    return (await this.discoverInfraContainersWithStatus()).containers;
  }

  /** A failed inventory cannot establish that a running service needs to be recreated. */
  async discoverInfraContainersWithStatus(): Promise<{
    ok: boolean;
    containers: Map<string, { running: boolean; containerName: string; serviceId: string }>;
  }> {
    const result = await this.shell.exec(
      `docker ps -a --filter "label=cds.managed=true" --filter "label=cds.type=infra" --format '{{.Names}}|{{.State}}|{{.Labels}}'`,
      { timeout: 30_000, executionLane: 'observation' },
    );

    const discovered = new Map<string, { running: boolean; containerName: string; serviceId: string }>();
    if (result.exitCode !== 0) return { ok: false, containers: discovered };
    if (!result.stdout.trim()) return { ok: true, containers: discovered };

    for (const line of result.stdout.trim().split('\n')) {
      if (!line) continue;
      const [name, state, labels] = line.split('|');
      const idMatch = labels?.match(/cds\.service\.id=([^,]+)/);
      const serviceId = idMatch?.[1] || '';
      // 用 container name 做 key(全局唯一);value 同时携带 serviceId 供老 caller 兼容
      discovered.set(name, {
        running: state === 'running',
        containerName: name,
        serviceId,
      });
    }
    return { ok: true, containers: discovered };
  }

  /**
   * Discover CDS-managed app containers by Docker labels.
   * Returns a map of "branchId/profileId" → { running, containerName }.
   *
   * 同 discoverInfraContainers：移除了 `cds.network=` filter,改用 branchId
   * 关联,branch 自带 projectId 不会跨项目串数据。
   */
  async discoverAppContainers(): Promise<Map<string, { running: boolean; containerName: string; containerId?: string; branchId: string; profileId: string; network?: string }>> {
    return (await this.discoverAppContainersWithStatus()).containers;
  }

  async discoverAppContainersWithStatus(): Promise<{
    ok: boolean;
    containers: Map<string, { running: boolean; containerName: string; containerId?: string; branchId: string; profileId: string; network?: string; exitCode?: number; oomKilled?: boolean; finishedAt?: string }>;
  }> {
    const result = await this.shell.exec(
      `docker ps -a --filter "label=cds.managed=true" --filter "label=cds.type=app" --no-trunc --format '{{.Names}}|{{.State}}|{{.Labels}}|{{.ID}}'`,
      { timeout: 30_000, executionLane: 'observation' },
    );

    const discovered = new Map<string, { running: boolean; containerName: string; containerId?: string; branchId: string; profileId: string; network?: string; exitCode?: number; oomKilled?: boolean; finishedAt?: string }>();
    if (result.exitCode !== 0) return { ok: false, containers: discovered };
    if (!result.stdout.trim()) return { ok: true, containers: discovered };

    const ambiguous = new Set<string>();
    for (const line of result.stdout.trim().split('\n')) {
      if (!line) continue;
      const [name, state, labels, containerId] = line.split('|');
      const branchMatch = labels?.match(/cds\.branch\.id=([^,]+)/);
      const profileMatch = labels?.match(/cds\.profile\.id=([^,]+)/);
      const networkMatch = labels?.match(/cds\.network=([^,]+)/);
      if (branchMatch && profileMatch) {
        const key = `${branchMatch[1]}/${profileMatch[1]}`;
        const currentName = this.networkResolver?.getAppContainerName?.(branchMatch[1], profileMatch[1]);
        if (currentName && name !== currentName) continue;
        // docker ps 的先后顺序不代表发布身份。没有状态指针且同标签多容器时不猜。
        if (ambiguous.has(key)) continue;
        if (discovered.has(key)) { discovered.delete(key); ambiguous.add(key); continue; }
        discovered.set(key, {
          running: state === 'running',
          containerName: name,
          ...(/^[a-f0-9]{64}$/.test(containerId || '') ? { containerId } : {}),
          branchId: branchMatch[1],
          profileId: profileMatch[1],
          ...(networkMatch?.[1] ? { network: networkMatch[1] } : {}),
        });
      }
    }
    // Batch inspection only for exited containers, never expose environment or
    // credentials. Failed inspection leaves metadata unknown: recovery fails closed.
    const exited = [...discovered.values()].filter((c) => !c.running);
    if (exited.length) {
      const inspection = await this.shell.exec(
        `docker inspect --format '{{.Name}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.FinishedAt}}' ${exited.map((c) => this.shellQuote(c.containerName)).join(' ')}`,
        { timeout: 30_000, executionLane: 'observation' },
      );
      if (inspection.exitCode === 0) {
        const byName = new Map(exited.map((c) => [c.containerName, c]));
        for (const line of inspection.stdout.trim().split('\n')) {
          const [name, code, oom, finishedAt] = line.split('|');
          const found = byName.get(name?.replace(/^\//, ''));
          if (!found || !/^-?\d+$/.test(code || '') || !['true', 'false'].includes(oom)) continue;
          found.exitCode = Number(code);
          found.oomKilled = oom === 'true';
          found.finishedAt = finishedAt;
        }
      }
    }
    return { ok: true, containers: discovered };
  }

  /** Check health of an infrastructure container */
  async getInfraHealth(containerName: string): Promise<'healthy' | 'unhealthy' | 'starting' | 'none'> {
    const result = await this.shell.exec(
      `docker inspect --format="{{.State.Health.Status}}" ${containerName} 2>/dev/null || echo none`,
      { timeout: 5000, executionLane: 'observation', executionPurpose: 'deployment-check' },
    );
    const status = result.stdout.trim();
    if (['healthy', 'unhealthy', 'starting'].includes(status)) {
      return status as 'healthy' | 'unhealthy' | 'starting';
    }
    return 'none';
  }

  /**
   * 确保指定的 docker network 存在。Week 4.9 起每个项目有独立 network
   * `cds-proj-<id>`,deploy 前先 ensure 当前 entry/service 的 network。
   *
   * 兼容老调用方：网络名缺省时退回到 config.dockerNetwork（pre-P4 共享网络）。
   */
  private async ensureNetwork(network?: string): Promise<void> {
    const target = network || this.config.dockerNetwork;
    await ensureDockerNetworkWithReclaim(this.shell, target, { deploymentCheck: true });
  }

  /**
   * 分支级隔离：把 app 容器连到共享 infra 网（无别名，仅为可达共享 mysql/redis）。
   * 无别名 → 兄弟分支无法在共享网上按 app 别名解析到本容器，杜绝跨分支串流。
   * 幂等：已连上视为成功；其它失败（含「容器不存在」）一律抛错——infra 可达性是硬需求，
   * 连不上 DB 的容器没意义，宁可让部署显式失败而非静默起一个连不到数据库的容器。
   * 唯一调用方是 create→connect→start 时序：容器在本调用前刚 `docker create` 成功（exitCode 已校验），
   * 故连接时「no such container」不是良性并发 race，而是真异常——若吞掉，后续 `docker start` 会把 app
   * 只挂在分支网、连不上共享 infra，DB/redis DNS 解析失败却 deploy 报成功（Bugbot「Infra connect failure
   * ignored silently」）。因此不再容忍该错误。
   */
  private async connectContainerToSharedNetwork(
    containerName: string,
    network: string,
    ctx: { projectId?: string; branchId?: string; profileId?: string; requestId?: string; operationId?: string; assertCurrent?: (step: string) => void } = {},
  ): Promise<void> {
    const result = await this.qualifiedShell(ctx.assertCurrent).exec(`docker network connect ${network} ${containerName}`);
    if (result.exitCode === 0) return;
    const stderr = (result.stderr || '').toLowerCase();
    if (stderr.includes('already exists') || stderr.includes('already connected')) return;
    this.recordContainerEvent({
      severity: 'error',
      source: 'cds-container-service',
      action: 'app.network.connect.failed',
      message: `connect ${containerName} to shared infra net ${network} failed`,
      projectId: ctx.projectId ?? null,
      branchId: ctx.branchId ?? null,
      profileId: ctx.profileId ?? null,
      requestId: ctx.requestId,
      operationId: ctx.operationId,
      containerName,
      command: {
        name: 'docker network connect',
        exitCode: result.exitCode,
        stdoutPreview: result.stdout,
        stderrPreview: result.stderr,
      },
      details: { network },
    });
    throw new Error(`把容器 "${containerName}" 连接到共享 infra 网 "${network}" 失败:\n${combinedOutput(result)}`);
  }

  /**
   * 分支删除时尽力清理其专属分支网（cds-br-<id>）。应在该分支所有容器 rm 之后调用。
   * 网络仍被占用 / 不存在 → 吞掉（空网无害，下次再清）。共享 infra 网（cds-proj-<id>）绝不删。
   */
  async cleanupUnusedReplacementNetworks(entry: BranchEntry, context: ContainerRemoveContext = {}): Promise<void> {
    const prefix = `${branchAppNetworkName(entry.id).slice(0, 27)}-r-`;
    for (const network of [...(entry.replacementNetworks || [])]) {
      if (!network.startsWith(prefix) || !/^[a-f0-9]{32}$/.test(network.slice(prefix.length))) continue;
      const refs = Object.values(entry.services).flatMap(service => serviceRuntimeRefs(service).map(runtime => ({ service, runtime })));
      if (refs.some(({ runtime }) => runtime.networkName === network)) continue;
      const shell = this.qualifiedShell(context.assertCurrent);
      await deploymentPhaseBudget.run('cleanup', { projectId: entry.projectId, branchId: entry.id,
        operationId: context.operationId, operationGeneration: context.operationGeneration }, async () => {
        const networkView = await shell.exec(`docker network inspect --format ${this.shellQuote('{{json .Labels}}')} ${this.shellQuote(network)}`,
          { timeout: 5000, executionLane: 'observation' });
        context.assertCurrent?.('after unused replacement network ownership');
        if (networkView.exitCode !== 0) {
          if (!/No such network|not found/i.test(combinedOutput(networkView))) throw new Error('待回收网络状态未确认，保留回收责任');
          entry.replacementNetworks = entry.replacementNetworks?.filter(name => name !== network);
          return;
        }
        const labels = JSON.parse(networkView.stdout);
        if (labels?.['cds.type'] !== 'replacement-network' || labels?.['cds.project.id'] !== (entry.projectId || '_unknown')
          || labels?.['cds.branch.id'] !== entry.id) throw new Error('待回收网络归属不匹配，拒绝回收');
        for (const { service, runtime } of refs) {
          if (!runtime.aliasNetworks?.includes(network) && !runtime.connectedNetworks?.includes(network)) continue;
          const owned = await this.inspectOwnedRuntime(entry, service.profileId, runtime, false);
          context.assertCurrent?.('after unused replacement network identity');
          if (!owned) continue;
          const disconnected = await shell.exec(`docker network disconnect ${this.shellQuote(network)} ${this.shellQuote(owned.containerId!)}`);
          if (disconnected.exitCode !== 0 && !/not connected|No such network/i.test(combinedOutput(disconnected))) return;
          context.assertCurrent?.('after unused replacement network disconnect');
          runtime.aliasNetworks = runtime.aliasNetworks?.filter(name => name !== network);
          runtime.connectedNetworks = runtime.connectedNetworks?.filter(name => name !== network);
        }
        const removed = await shell.exec(`docker network rm ${this.shellQuote(network)}`);
        context.assertCurrent?.('after unused replacement network remove');
        if (removed.exitCode === 0 || /No such network|not found/i.test(combinedOutput(removed))) {
          entry.replacementNetworks = entry.replacementNetworks?.filter(name => name !== network);
        }
      }, { check: () => context.assertCurrent?.('before unused replacement network cleanup') });
    }
  }

  async removeBranchNetwork(branchId: string, replacementNetworks: readonly string[] = []): Promise<void> {
    const canonical = branchAppNetworkName(branchId);
    const prefix = `${canonical.slice(0, 27)}-r-`;
    const names = [canonical, ...replacementNetworks.filter(name => name.startsWith(prefix)
      && /^[a-f0-9]{32}$/.test(name.slice(prefix.length)))];
    for (const net of new Set(names)) {
    try {
      const r = await this.shell.exec(`docker network rm ${net}`);
      if (r.exitCode !== 0) {
        const s = (r.stderr || '').toLowerCase();
        if (!s.includes('not found') && !s.includes('no such network')) {
          console.warn(`[branch-network] 清理分支网 ${net} 失败(忽略): ${(r.stderr || '').slice(0, 160)}`);
        }
      }
    } catch (err) {
      console.warn(`[branch-network] 清理分支网 ${net} 异常(忽略): ${(err as Error).message}`);
    }
    }
  }

  /**
   * Bug C fix(2026-05-10) — 把现有 infra 容器幂等连到 project network 上。
   *
   * 场景:project network 被重建 / project 被删后重建 / 用户手动 docker network
   * rm 之后,running infra 容器仍连在老 network 上,profile 容器(连在新 network)
   * 内 `getent hosts redis nacos` 拿到 NXDOMAIN。
   *
   * 调用时机:startInfraService 复用 running 容器或 docker start 唤醒之后。
   *
   * 失败语义:
   *   - 已经连上 → docker 报 "endpoint with name X already exists" exitCode!=0,
   *     吞掉,这是预期幂等。
   *   - network 不存在 → 上层 ensureNetwork 已先建,不会发生。
   *   - 其它失败 → 仅 console.warn,不抛 — infra reuse 路径必须保持
   *     "默认共享数据库不动" 的语义,失败也别 break 上层 deploy。
   */
  /**
   * 复用已存在的 infra 容器时，体检它有没有日志限额（Codex PR #1275 六轮 P2）。
   *
   * 日志限额只在 `docker run` 创建那条路径上加得了。而 infra 是**共享长生命周期**
   * 容器，绝大多数部署走的都是「已在跑 → 直接复用」或「stopped → docker start 唤醒」
   * 两条早返回路径 —— 于是现网那些跑了几个月的 mongo / redis / mysql 至今仍是
   * 无上限的 json-file 日志，正是把根盘写满的那个根因，本 PR 若只管新建容器就等于没治。
   *
   * docker 不能给存量容器改 log-opt，唯一出路是重建；而重建共享数据库会断掉所有连接，
   * 绝不能由 deploy 流程自作主张。所以这里只做**可执行的告警**：报出是哪个容器、
   * 后果是什么、以及一条明确的迁移指令（走 CDS 自己的重启接口，它会 stop+rm 后按当前
   * 定义重建，从而带上限额），让运维在低峰期一条命令搞定。
   *
   * 只在缺限额时打印，且失败一律吞掉 —— 体检绝不能影响复用语义。
   */
  /**
   * 复用已存在 infra 容器时的体检：**日志限额 + 保护标记两项都查**。
   *
   * 两项都只在 `docker run` 那条路径上生效，而升级过来的存量部署走的全是复用路径
   * （容器早就在跑），docker 又无法给已存在容器补 label / 改 log-opt —— 唯一出路是
   * 重建，而重建会断连，脚本不该自作主张。所以这里只体检 + 明示补救。
   *
   * 早期版本只查日志限额（Codex PR #1275 十一轮 P2）：一个已经有 max-size、却没有
   * `cds.protected=true` 的老容器会**一声不吭地通过体检**，而运维手册里那条
   * `--filter label!=cds.protected=true` 的安全清理命令照样能把它 prune 掉 ——
   * 恰恰是这条标记要保护的东西。两项必须分别判、分别报。
   */
  /**
   * 复用/唤醒既有 MySQL 容器时，如实报告连接上限有没有生效。
   *
   * 事故背景（2026-08-29）：mdimp 两台 MySQL 跑在出厂默认 max_connections=151 上，
   * 五个分支同时起来实测要 294 个连接，抢输的 Flyway 迁移直接 `Too many connections`。
   * CDS 因此在启动 infra 时补 `--max-connections`——但那只在 `docker run` 建容器时
   * 才写得进去。**升级和事故恢复恰恰走的是复用路径**：容器已经在跑（直接 return）
   * 或已停止（`docker start` 沿用创建时的命令），补的值一个字都没生效。
   *
   * 所以这里不去读 service 定义（那是「我们打算注入什么」），而是 inspect
   * **容器自己的 Config.Cmd**（那才是「现在真正在跑的命令」）——
   * predicate-and-wiring-discipline 形状 6：判据要读真正生效的那个值。
   *
   * 判定为「尚未生效」时只发 warn 并指出显式路径，不自动重建：
   * 共享 MySQL 是 long-lived 的，重建会掐断所有分支在用的连接，那是停机不是修复。
   * 要让它生效走 `POST /api/infra/:id/restart`（stop + rm，下次 startInfraService
   * 看不到容器就会用新命令 docker run 重建）。
   */
  private async auditMysqlConnectionLimit(
    service: InfraService,
    pendingMax: number | null,
  ): Promise<void> {
    if (pendingMax === null) return;
    try {
      const r = await this.shell.exec(
        `docker inspect --format='{{json .Config.Cmd}}' ${service.containerName}`,
      );
      if (r.exitCode !== 0) return;
      const raw = (r.stdout || '').trim().replace(/^'|'$/g, '');
      let cmd: string[] = [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) cmd = parsed.map((c) => String(c));
      } catch {
        // inspect 输出不是合法 JSON（容器无 Cmd 时为 null）——当作没声明处理。
        cmd = [];
      }
      // 判「声明的值够不够」，不是判「有没有声明」。容器创建时可能带着一个更低的
      // 旧值（例如 --max-connections=300），而现在 CDS 想要 1000——只看有没有声明
      // 会把这种欠配静默放过（Codex 在 PR #1454 的 P2，形状 8：一份声明不等于
      // 想要的值已生效）。
      const declared = parseDeclaredMaxConnections(cmd);
      if (declared !== null && declared >= pendingMax) return;
      const currentDesc = declared === null ? '镜像默认' : `--max-connections=${declared}`;
      this.recordContainerEvent({
        severity: 'warn',
        source: 'infra-connection-defaults',
        action: 'infra.mysql.max-connections-pending',
        // 补救 URL 必须带 ?project=：同名 infra id（如 `mysql`）在多个项目都存在时，
        // /infra/:id/restart 的 resolveInfraProject 会判 ambiguous 并 400 要求带项目。
        // 一个点了就 400 的「下一步」等于没给（minimal-user-input 的可诊断义务）。
        message: `${service.containerName}: 当前以 ${currentDesc} 运行，低于 CDS 按分支扇出要补的 --max-connections=${pendingMax}（复用既有容器不会改启动命令）。让它生效请走 POST /api/infra/${service.id}/restart?project=${service.projectId} 重建容器。`,
        projectId: service.projectId,
        serviceId: service.id,
        containerName: service.containerName,
        status: 'warn',
      });
    } catch {
      // 审计失败不该拦住启动。
    }
  }

  private async auditInfraLogLimit(service: InfraService): Promise<void> {
    const unknown = () => {
      try {
        console.warn(`[infra-audit] ${service.containerName} 日志与保护状态无法确认；保留现有容器，未自动重建。`);
        this.recordContainerEvent({
          severity: 'warn', source: 'cds-container-service', action: 'infra.protection-audit.unknown',
          message: 'reused infra logging or protection state unavailable',
          projectId: service.projectId, serviceId: service.id, containerName: service.containerName,
          details: { logLimitStatus: 'unknown', protectedLabelStatus: 'unknown' },
      });
      } catch { /* Best-effort audit reporting must not block existing-container reuse. */ }
    };
    try {
      const r = await this.shell.exec(
        `docker inspect --format='{"logConfig":{{json .HostConfig.LogConfig}},"protected":{{json (index .Config.Labels "cds.protected")}}}' ${service.containerName}`,
        { timeout: 5000, executionLane: 'observation' },
      );
      if (r.exitCode !== 0 || r.stderr.trim() || Buffer.byteLength(r.stdout) > 4096) { unknown(); return; }
      let actual: { logConfig?: unknown; protected?: unknown };
      try { actual = JSON.parse(r.stdout); } catch { unknown(); return; }
      if (!actual || typeof actual !== 'object' || Array.isArray(actual)
        || !Object.hasOwn(actual, 'logConfig') || !Object.hasOwn(actual, 'protected')
        || !actual.logConfig || typeof actual.logConfig !== 'object' || Array.isArray(actual.logConfig)
        || actual.protected !== null && typeof actual.protected !== 'string') { unknown(); return; }
      const bounded = hasBoundedDockerLogs(actual.logConfig);
      const hasProtection = actual.protected === 'true';
      const missing: string[] = [];
      if (!bounded) missing.push('日志限额（json-file/max-size/max-file）');
      if (!hasProtection) missing.push('保护标记（label cds.protected=true）');
      if (missing.length === 0) return;
      const consequences = [
        !bounded ? '实际日志驱动或轮转上限不满足受管约束，不能确认磁盘占用有界' : '',
        !hasProtection ? '停止后缺少保护标记，可能被通用清理命令误删' : '',
      ].filter(Boolean).join('；');
      console.warn(
        `[infra-audit] ${service.containerName} 缺少：${missing.join('、')}（复用已存在的容器，docker 无法补改）。`
        + ` ${consequences}。需要受保护的维护交接；普通复用不会重建或截断现有容器。`,
      );
      this.recordContainerEvent({
        severity: 'warn', source: 'cds-container-service', action: 'infra.protection-audit.missing',
        message: `reused infra container missing ${missing.join(' + ')}: ${service.containerName}`,
        projectId: service.projectId, serviceId: service.id, containerName: service.containerName,
        details: { missingLogLimit: !bounded, missingProtectedLabel: !hasProtection,
          remedy: 'protected-maintenance-handover', reason: 'existing container logging and protection settings are not changed by reuse' },
      });
    } catch { unknown(); }
  }

  private async ensureInfraOnNetwork(
    containerName: string,
    aliases: string[],
    network: string,
  ): Promise<void> {
    const aliasFlags = (aliases || []).filter(Boolean).map((a) => `--alias ${a}`).join(' ');
    const result = await this.shell.exec(
      `docker network connect ${aliasFlags} ${network} ${containerName}`,
    );
    if (result.exitCode === 0) return;
    const stderr = (result.stderr || '').toLowerCase();
    // 已经在 network 上 → 检查别名是否齐,缺则 disconnect+reconnect 修补
    // (Bug D-residual 2026-05-10):reuse 路径下老容器只有长别名,本次升级后
    // 需要补短别名(mysql-mdimp → mysql),否则 profile 容器仍 NXDOMAIN。
    if (stderr.includes('already exists') || stderr.includes('already connected')) {
      await this.reconcileNetworkAliases(containerName, aliases, network);
      return;
    }
    // 容器不存在(race:被人手动删了) → 上层 reconcile 会发现并重建
    if (stderr.includes('no such container')) return;
    console.warn(
      `[infra] network connect ${network} → ${containerName} 失败(忽略,继续): ${(result.stderr || result.stdout || '').slice(0, 200)}`,
    );
  }

  /**
   * Bug D-residual(2026-05-10):用 docker inspect 检查容器在 network 上的现有
   * 别名,与 desired 集合对比;缺则 disconnect + reconnect 重建,补齐别名。
   *
   * disconnect+reconnect 会瞬断这个容器在该 network 上的连接(< 1 秒),对
   * shared infra 是可接受的代价 —— alternative 是逼用户手动删容器重建,体验
   * 更差。已经齐全则直接 return,零副作用。
   */
  private async reconcileNetworkAliases(
    containerName: string,
    desiredAliases: string[],
    network: string,
  ): Promise<void> {
    const desired = (desiredAliases || []).filter(Boolean);
    if (desired.length === 0) return;
    // 取容器在 target network 上的现有 aliases
    const inspect = await this.shell.exec(
      `docker inspect --format='{{json .NetworkSettings.Networks.${network}.Aliases}}' ${containerName}`,
    );
    if (inspect.exitCode !== 0) {
      console.warn(`[infra] inspect ${containerName} on ${network} 失败,跳过 alias 修补`);
      return;
    }
    let existing: string[] = [];
    try {
      const raw = inspect.stdout.trim();
      if (raw && raw !== 'null') existing = JSON.parse(raw) || [];
    } catch {
      // 解析失败也走"补齐"路径,disconnect+reconnect 一次保险
    }
    const missing = desired.filter((a) => !existing.includes(a));
    if (missing.length === 0) return;
    // 有缺失 → 重连补齐
    const aliasFlags = desired.map((a) => `--alias ${a}`).join(' ');
    await this.shell.exec(`docker network disconnect ${network} ${containerName}`);
    const reconnect = await this.shell.exec(
      `docker network connect ${aliasFlags} ${network} ${containerName}`,
    );
    if (reconnect.exitCode !== 0) {
      console.warn(
        `[infra] reconcile aliases ${desired.join(',')} on ${containerName} 失败: ${(reconnect.stderr || '').slice(0, 200)}`,
      );
    }
  }
}
