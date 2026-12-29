using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using System.Diagnostics;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// MAP 基础设施 Agent 工作台会话接口。
/// P1 只提供 MAP 侧会话骨架，CDS 容器生命周期后续接入。
/// </summary>
[ApiController]
[Route("api/infra-agent-sessions")]
[Authorize]
public class InfraAgentSessionsController : ControllerBase
{
    private const string UnconfiguredRemoteSmokeHost = "<configure-CDS_AGENT_SMOKE_CDS_HOST>";
    private const string ControllerSource = "infra-agent-sessions-controller";

    private readonly IInfraAgentSessionService _service;
    private readonly IClaudeSidecarRouter? _sidecarRouter;
    private readonly IDynamicSidecarRegistry? _sidecarRegistry;
    private readonly IInfraAgentRuntimeAdapter? _runtimeAdapter;
    private readonly IInfraAgentRuntimeProfileService? _runtimeProfiles;
    private readonly IConfiguration? _configuration;
    private readonly PrdAgent.Infrastructure.Services.AgentRuntime.GatewayReviewRuntimeAdapter? _liteReviewAdapter;

    public InfraAgentSessionsController(
        IInfraAgentSessionService service,
        IClaudeSidecarRouter? sidecarRouter = null,
        IDynamicSidecarRegistry? sidecarRegistry = null,
        IInfraAgentRuntimeAdapter? runtimeAdapter = null,
        IInfraAgentRuntimeProfileService? runtimeProfiles = null,
        IConfiguration? configuration = null,
        PrdAgent.Infrastructure.Services.AgentRuntime.GatewayReviewRuntimeAdapter? liteReviewAdapter = null)
    {
        _service = service;
        _sidecarRouter = sidecarRouter;
        _sidecarRegistry = sidecarRegistry;
        _runtimeAdapter = runtimeAdapter;
        _runtimeProfiles = runtimeProfiles;
        _configuration = configuration;
        _liteReviewAdapter = liteReviewAdapter;
    }

    [HttpGet("event-schema")]
    public IActionResult EventSchema()
    {
        return Ok(ApiResponse<object>.Ok(new { items = InfraAgentEventSchema.Items }));
    }

    [HttpGet("runtime-status")]
    public async Task<IActionResult> RuntimeStatus([FromQuery] bool refreshDiscovery = false, CancellationToken ct = default)
    {
        if (_sidecarRouter == null)
        {
            return Ok(ApiResponse<object>.Ok(new
            {
                isConfigured = false,
                instanceCount = 0,
                healthyCount = 0,
                instances = Array.Empty<object>(),
                error = "sidecar router not registered"
            }));
        }

        if (refreshDiscovery && _sidecarRegistry != null)
        {
            await _sidecarRegistry.RefreshAsync(ct);
        }

        var desiredRuntimeAdapter = InfraAgentRuntimeAdapterDefaults.ResolveSidecarRuntimeAdapter();
        var userId = this.GetRequiredUserId();
        var profile = _runtimeProfiles == null
            ? null
            : await ResolveDefaultRuntimeProfileDiagnosticsAsync(userId, desiredRuntimeAdapter, ct);
        var baseDiagnostics = await _sidecarRouter.GetDiagnosticsAsync(ct);
        var commercialReadiness = BuildCommercialReadiness(
            baseDiagnostics,
            desiredRuntimeAdapter,
            profile);
        var runtimeProfileRepairPlan = BuildRuntimeProfileRepairPlan(profile);
        var nextCyclePlan = BuildNextCyclePlan(profile, runtimeProfileRepairPlan);
        var debugCommands = BuildDebugCommands(
            baseDiagnostics,
            desiredRuntimeAdapter,
            profile,
            BuildRemoteSmokePrefix(_configuration));
        var executionPanel = BuildExecutionPanel(commercialReadiness, nextCyclePlan, debugCommands);
        var diagnostics = baseDiagnostics with
        {
            DesiredRuntimeAdapter = desiredRuntimeAdapter,
            RuntimeTransport = _runtimeAdapter?.AdapterKind,
            DefaultRuntimeProfile = profile,
            CommercialReadiness = commercialReadiness,
            RuntimeProfileRepairPlan = runtimeProfileRepairPlan,
            NextCyclePlan = nextCyclePlan,
            DebugCommands = debugCommands,
            ExecutionPanel = executionPanel,
            LiteReviewAvailable = _liteReviewAdapter?.IsConfigured == true,
            NextActions = MergeNextActions(
                baseDiagnostics.NextActions,
                profile)
        };
        return Ok(ApiResponse<object>.Ok(new { diagnostics, discoveryRefreshed = refreshDiscovery && _sidecarRegistry != null }));
    }

    private static SidecarExecutionPanel BuildExecutionPanel(
        SidecarCommercialReadinessDiagnostics readiness,
        SidecarNextCyclePlan nextCyclePlan,
        IReadOnlyList<SidecarDebugCommand> debugCommands)
    {
        var commercialComplete = readiness.Gates.All(x =>
            string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var blockingGate = readiness.Gates.FirstOrDefault(x =>
            !string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var blockedCycleItem = nextCyclePlan.Items.FirstOrDefault(x =>
            !string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var blockingCode = blockingGate?.Code ?? blockedCycleItem?.BlockedBy ?? blockedCycleItem?.Code ?? string.Empty;
        var command = SelectExecutionCommand(blockingCode, debugCommands);
        var deploymentAdvice = BuildDeploymentAdvice(readiness.Overall, blockingCode, commercialComplete);
        var runbook = BuildExecutionRunbook(blockingCode, debugCommands);
        var gateCounts = readiness.Gates
            .GroupBy(x => x.Status, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(x => x.Key, x => x.Count(), StringComparer.OrdinalIgnoreCase);
        var timeline = nextCyclePlan.Items
            .OrderBy(x => x.Order)
            .Select(x => new SidecarExecutionPanelStep(
                x.Order,
                x.Code,
                x.Title,
                x.Status,
                x.BlockedBy))
            .ToArray();
        var currentStep = timeline.FirstOrDefault(x =>
            !string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var stepTotal = timeline.Length;
        var stepIndex = currentStep?.Order ?? stepTotal;
        var passedSteps = timeline.Count(x =>
            string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var pendingSteps = Math.Max(0, stepTotal - passedSteps);
        var taskBoard = BuildExecutionTaskBoard(readiness, blockingCode);

        return new SidecarExecutionPanel(
            readiness.Overall,
            commercialComplete,
            blockingCode,
            blockingGate?.Message
                ?? blockedCycleItem?.NextActions?.FirstOrDefault()
                ?? "商业级门禁已通过。",
            deploymentAdvice,
            command?.Command ?? string.Empty,
            command?.Code ?? string.Empty,
            BuildCommandSafety(command?.Code),
            runbook,
            gateCounts,
            stepIndex,
            stepTotal,
            passedSteps,
            pendingSteps,
            currentStep,
            timeline,
            taskBoard,
            EstimateNextStepEta(blockingCode),
            BuildTimeSinkAdvice(blockingCode));
    }

    private static IReadOnlyList<SidecarExecutionTask> BuildExecutionTaskBoard(
        SidecarCommercialReadinessDiagnostics readiness,
        string blockingCode)
    {
        static string GateStatus(SidecarCommercialReadinessDiagnostics readiness, string code)
        {
            return readiness.Gates.FirstOrDefault(x =>
                    string.Equals(x.Code, code, StringComparison.OrdinalIgnoreCase))?.Status
                ?? "pending";
        }

        var a0Done = string.Equals(GateStatus(readiness, "A0"), "pass", StringComparison.OrdinalIgnoreCase);
        var r0Done = string.Equals(GateStatus(readiness, "R0"), "pass", StringComparison.OrdinalIgnoreCase);
        var r1Done = string.Equals(GateStatus(readiness, "R1"), "pass", StringComparison.OrdinalIgnoreCase);
        var providerDone = new[] { "S1", "S2", "S3" }.All(code =>
            string.Equals(GateStatus(readiness, code), "pass", StringComparison.OrdinalIgnoreCase));
        var r0Active = string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase);
        var r1Active = string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase);
        var providerActive = blockingCode.StartsWith("S", StringComparison.OrdinalIgnoreCase);

        return new[]
        {
            new SidecarExecutionTask(
                1,
                "A0",
                "Official SDK adapter boundary",
                a0Done ? "done" : "blocked",
                a0Done ? "Keep legacy loop as explicit fallback only." : "Run official SDK boundary smoke and fix adapter contract gaps.",
                a0Done ? "done" : "5-15 min",
                "scripts/smoke-cds-agent-official-sdk-boundary.sh"),
            new SidecarExecutionTask(
                2,
                "R0.1",
                "Runtime pool evidence and branch isolation",
                r0Done ? "done" : r0Active ? "active" : "waiting",
                r0Done ? "Keep branch services restricted to api/admin." : "Collect CDS-managed runtime facts before any deploy or provider smoke.",
                r0Done ? "done" : "15-45 sec",
                "scripts/collect-cds-agent-runtime-pool-evidence.sh"),
            new SidecarExecutionTask(
                3,
                "R0.2",
                "CDS-managed runtime fact source",
                "done",
                "Fact source and non-fake session ownership guard are in place; SSH/image remain fallback only.",
                "done",
                "doc/design.cds.agent.managed-runtime-fact-source.md"),
            new SidecarExecutionTask(
                4,
                "R0.3",
                "CDS-managed official SDK runtime",
                "done_minimal",
                "CDS agent sessions can dispatch to a CDS-managed branch-service official SDK transport.",
                "done",
                "cds/tests/routes/remote-hosts-instances.test.ts"),
            new SidecarExecutionTask(
                5,
                "R0.4",
                "MAP session transport smoke",
                "done",
                "MAP uses CDS session/discovery/cancel/log APIs; direct runtime queue is explicit fallback only.",
                "done",
                "scripts/smoke-cds-agent-map-session-transport.sh"),
            new SidecarExecutionTask(
                6,
                "R0V",
                "Managed runtime live evidence",
                r0Done ? "done" : r0Active ? "done_blocked" : "waiting",
                r0Done ? "Live runtime capacity is available." : "Live evidence is complete; current blocker is CDS-managed runtime capacity, not SSH/env/image input.",
                r0Done ? "done" : "done",
                "scripts/collect-cds-agent-runtime-pool-evidence.sh"),
            new SidecarExecutionTask(
                7,
                "R0.5",
                "CDS-managed runtime capacity contract",
                r0Done ? "done" : r0Active ? "done_minimal" : "waiting",
                r0Done ? "CDS-managed runtime capacity is available." : "CDS capacity contract is in place; remote host/env/image remain operator fallback.",
                r0Done ? "done" : "done",
                "scripts/smoke-cds-agent-managed-runtime-capacity.sh"),
            new SidecarExecutionTask(
                8,
                "R0.6",
                "CDS-managed runtime capacity reconciler",
                r0Done ? "done" : r0Active ? "done_minimal" : "waiting",
                r0Done ? "CDS-managed runtime capacity is available." : "CDS local reconciler/API contract is in place; next is live container apply evidence.",
                r0Done ? "done" : "done",
                "CDS /api/projects/:id/runtime-capacity + reconciler smoke"),
            new SidecarExecutionTask(
                9,
                "R0.7",
                "CDS-managed runtime live apply",
                r0Done ? "done" : r0Active ? "active" : "waiting",
                r0Done ? "Live runtime capacity is available." : "Local liveApply uses CDS container service; run live evidence until official SDK runtime is running.",
                r0Done ? "done" : "next",
                "CDS runtime-capacity/reconcile + live evidence"),
            new SidecarExecutionTask(
                10,
                "R1",
                "Claude Code provider-switch profile",
                r1Done ? "done" : r1Active ? "active" : r0Done ? "next" : "blocked",
                r1Done ? "Default profile is compatible and has provider secret." : "Configure claude-sdk runtime + anthropic protocol; cc-switch/DeepSeek can use a custom provider secret.",
                r1Done ? "done" : "35-55 min",
                "scripts/smoke-cds-agent-r1-profile-repair.sh"),
            new SidecarExecutionTask(
                11,
                "S1-S3",
                "Provider read/approval/stop cycle",
                providerDone ? "done" : providerActive ? "active" : r0Done && r1Done ? "next" : "blocked",
                providerDone ? "Provider cycle evidence is complete." : "Run read-only, approval, and stop smokes with explicit provider opt-in.",
                providerDone ? "done" : "10-25 min",
                "scripts/smoke-cds-agent-official-sdk-run.sh + scripts/smoke-cds-agent-official-sdk-controls.sh"),
            new SidecarExecutionTask(
                12,
                "V1",
                "Real runtime visual verification",
                providerDone ? "next" : "blocked",
                "Capture /cds-agent with real sessionId, traceId, adapter, workspace, events, and errors.",
                "3-8 min after live runtime",
                "remote screenshot from the real user entry")
        };
    }

    private static string EstimateNextStepEta(string blockingCode)
    {
        if (string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase))
        {
            return "R0.7 CDS-managed runtime live apply; do not ask for SSH/env/image as product inputs.";
        }

        if (string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase))
        {
            return "35-55 min to validate a Claude Code provider-switch CDS-managed profile; native Anthropic sk-ant is required only for api.anthropic.com.";
        }

        if (blockingCode.StartsWith("S", StringComparison.OrdinalIgnoreCase))
        {
            return "10-25 min with explicit provider-call opt-in and live runtime available.";
        }

        if (string.Equals(blockingCode, "V1", StringComparison.OrdinalIgnoreCase))
        {
            return "3-8 min once a real live session exists.";
        }

        return "Run the current narrow command first; most local checks should finish in under 1 min.";
    }

    private static string BuildTimeSinkAdvice(string blockingCode)
    {
        if (string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase))
        {
            return "Do not spend time on normal preview redeploys or asking for SSH/image/env; the long path is defining CDS-managed runtime capacity, then one targeted smoke.";
        }

        if (string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase))
        {
            return "Do not redeploy for profile failures; validate the CDS-managed runtime profile/secret through runtime-status/smoke before any provider run.";
        }

        return "Prefer local static smokes and a single targeted remote verification over repeated build/deploy loops.";
    }

    private static IReadOnlyList<SidecarExecutionRunbookStep> BuildExecutionRunbook(
        string blockingCode,
        IReadOnlyList<SidecarDebugCommand> debugCommands)
    {
        var r0Active = string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase);
        var r1Active = string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase);
        var providerActive = blockingCode.StartsWith("S", StringComparison.OrdinalIgnoreCase);

        return new[]
        {
            BuildRunbookStep(
                1,
                "R0-evidence",
                "采集 runtime pool 证据",
                "runtime-pool-evidence",
                r0Active ? "active" : "pass",
                null,
                debugCommands),
            BuildRunbookStep(
                2,
                "R0-branch-clean-dry-run",
                "确认 branch-local sidecar 候选",
                "branch-isolation-dry-run",
                r0Active ? "next" : "pass",
                r0Active ? "runtime pool evidence" : null,
                debugCommands),
            BuildRunbookStep(
                3,
                "R0-branch-clean-apply",
                "精确确认后清理 branch sidecar residual",
                "branch-isolation-apply-confirmed",
                r0Active ? "blocked" : "pass",
                r0Active ? "explicit profile deletion approval" : null,
                debugCommands),
            BuildRunbookStep(
                4,
                "R0-shared-runtime-pool",
                "收口 CDS-managed official SDK runtime capacity",
                "managed-runtime-capacity",
                r0Active ? "next" : "pass",
                r0Active ? "branch isolation clean" : null,
                debugCommands),
            BuildRunbookStep(
                5,
                "R1-profile",
                "配置默认 Claude/Anthropic runtime profile",
                "r1-dry-run",
                r1Active ? "active" : r0Active ? "blocked" : "pass",
                r0Active ? "R0" : null,
                debugCommands),
            BuildRunbookStep(
                6,
                "S1-S3-provider-cycle",
                "执行一个周期 provider smoke 与视觉证据",
                "provider-cycle",
                providerActive ? "active" : (r0Active || r1Active) ? "blocked" : "ready",
                r0Active ? "R0" : r1Active ? "R1" : null,
                debugCommands)
        };
    }

    private static SidecarExecutionRunbookStep BuildRunbookStep(
        int order,
        string code,
        string title,
        string commandCode,
        string status,
        string? blockedBy,
        IReadOnlyList<SidecarDebugCommand> debugCommands)
    {
        var command = debugCommands.FirstOrDefault(x => string.Equals(x.Code, commandCode, StringComparison.OrdinalIgnoreCase));
        return new SidecarExecutionRunbookStep(
            order,
            code,
            title,
            commandCode,
            BuildCommandSafety(commandCode),
            status,
            blockedBy ?? command?.BlockedBy,
            BuildCommandApplyManifest(commandCode));
    }

    private static SidecarCommandApplyManifest? BuildCommandApplyManifest(string? commandCode)
    {
        if (string.Equals(commandCode, "remote-host-prepare", StringComparison.OrdinalIgnoreCase))
        {
            return new SidecarCommandApplyManifest(
                "remote_host_create_then_shared_runtime_deploy",
                "POST",
                $"{UnconfiguredRemoteSmokeHost}/api/cds-system/remote-hosts then /api/cds-system/remote-hosts/<hostId>/deploy-sidecar",
                new[]
                {
                    "CDS_HOST",
                    "AI_ACCESS_KEY or CDS_PROJECT_KEY",
                    "CDS_REMOTE_HOST_NAME",
                    "CDS_REMOTE_HOST_HOST",
                    "CDS_REMOTE_HOST_SSH_USER",
                    "CDS_REMOTE_HOST_SSH_PRIVATE_KEY or CDS_REMOTE_HOST_SSH_PRIVATE_KEY_FILE",
                    "CDS_AGENT_REMOTE_HOST_APPLY=1",
                    "CDS_AGENT_REMOTE_HOST_DEPLOY_SIDECAR=1",
                    "CDS_AGENT_SIDECAR_IMAGE"
                },
                new[]
                {
                    new SidecarCommandApplyPrecondition(
                        "branch_isolation_clean",
                        "true",
                        null,
                        false),
                    new SidecarCommandApplyPrecondition(
                        "enabled_remote_host",
                        ">=1",
                        "0",
                        false),
                    new SidecarCommandApplyPrecondition(
                        "sidecar_image_provided",
                        "true",
                        null,
                        false),
                    new SidecarCommandApplyPrecondition(
                        "apply_and_deploy_flags_enabled",
                        "true",
                        "false",
                        false)
                },
                "SMOKE_CDS_AGENT_SHARED_POOL_REMOTE=1 bash scripts/smoke-cds-agent-shared-service-pool.sh",
                "CDS_AGENT_REMOTE_HOST_POOL_RUN_DIR=/tmp/cds-agent-remote-host-pool-preflight bash scripts/run-cds-agent-remote-host-pool-with-evidence.sh",
                new[]
                {
                    "prepare.preflightReady",
                    "prepare.targetHostId",
                    "prepare.willCreateHost",
                    "prepare.missingConfig",
                    "prepare.invalidConfig",
                    "verdict"
                },
                new[]
                {
                    "CDS_REMOTE_HOST_ID",
                    "CDS_REMOTE_HOST_SSH_PORT",
                    "CDS_AGENT_SIDECAR_PORT",
                    "CDS_AGENT_SIDECAR_RELEASE_TAG"
                });
        }

        if (!string.Equals(commandCode, "branch-isolation-apply-confirmed", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        const string candidateProfileId = "claude-agent-sdk-runtime-v2-prd-agent";
        return new SidecarCommandApplyManifest(
            "destructive_remote_delete_build_profile",
            "DELETE",
            $"{UnconfiguredRemoteSmokeHost}/api/build-profiles/{candidateProfileId}",
            new[]
            {
                "CDS_HOST",
                "AI_ACCESS_KEY or CDS_PROJECT_KEY",
                "SMOKE_CDS_AGENT_BRANCH_ISOLATION_APPLY=1",
                "SMOKE_CDS_AGENT_BRANCH_ISOLATION_CONFIRM_PROFILE_ID=<unique candidateProfileIds[0]>"
            },
            new[]
            {
                new SidecarCommandApplyPrecondition(
                    "unique_candidate_profile",
                    "1",
                    null,
                    false),
                new SidecarCommandApplyPrecondition(
                    "confirmation_matches_candidate",
                    candidateProfileId,
                    null,
                    false),
                new SidecarCommandApplyPrecondition(
                    "apply_flag_enabled",
                    "1",
                    "0",
                    false)
            },
            "SMOKE_CDS_AGENT_BRANCH_ISOLATION_REMOTE=1 bash scripts/smoke-cds-agent-branch-isolation.sh",
            "bash scripts/run-cds-agent-branch-isolation-repair-with-evidence.sh",
            new[]
            {
                "verdict",
                "beforeContaminatedBranchCount",
                "afterContaminatedBranchCount",
                "applyManifest.preconditions"
            },
            null);
    }

    private static string BuildCommandSafety(string? commandCode)
    {
        return commandCode switch
        {
            "runtime-pool-evidence" => "read-only; no delete, deploy, restart, or provider call",
            "branch-isolation-dry-run" => "read-only dry-run; no remote deletion",
            "branch-isolation-apply-confirmed" => "destructive remote state change; deletes the confirmed BuildProfile and requires post-check",
            "managed-runtime-capacity" => "read-only capacity/fact-source check; no SSH, image push, deploy, restart, or provider call",
            "managed-runtime-fact-source" => "read-only design/fact-source check; no SSH, image push, deploy, restart, or provider call",
            "remote-host-prepare" => "operator/debug fallback only; dry-run by default; not the product path",
            "doctor" => "read-only local/remote diagnostics",
            "official-sdk-boundary" => "read-only local contract smoke",
            "r1-dry-run" => "read-only/default-safe profile repair preview",
            "r1-apply" => "writes a CDS-managed runtime profile only for native Anthropic template repair; custom provider-switch profiles should use the product profile form/import path",
            "provider-cycle" => "real provider calls; requires explicit allow flag and a CDS-managed provider-switch profile/secret",
            "non-code-compat" => "read-only local compatibility smoke",
            _ => "inspect command before running"
        };
    }

    private static string BuildDeploymentAdvice(
        string readinessOverall,
        string blockingCode,
        bool commercialComplete)
    {
        if (commercialComplete)
        {
            return "商业级门禁已通过；只有新代码变更、promotion 或环境切换时才需要重新部署。";
        }

        if (string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase))
        {
            return "不要靠普通 preview redeploy 解决 R0，也不要向用户索要 SSH/image/env；当前产品 blocker 是 CDS_MANAGED_RUNTIME_CAPACITY。";
        }

        if (string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase)
            || (string.IsNullOrWhiteSpace(blockingCode)
                && string.Equals(readinessOverall, "profile-blocked", StringComparison.OrdinalIgnoreCase)))
        {
            return "不要靠重新部署解决 R1；当前阻塞是 CDS-managed Claude Code provider-switch profile，需要保存 claude-sdk runtime + anthropic protocol 的兼容上游后重跑 one-cycle。";
        }

        if (blockingCode.StartsWith("S", StringComparison.OrdinalIgnoreCase)
            || string.Equals(readinessOverall, "ready_for_provider_smokes", StringComparison.OrdinalIgnoreCase)
            || string.Equals(readinessOverall, "provider-smokes-required", StringComparison.OrdinalIgnoreCase))
        {
            return "不要重复部署；下一步是显式开启 provider smoke，补齐 S1/S2/S3 的真实调用证据。";
        }

        if (string.Equals(blockingCode, "A0", StringComparison.OrdinalIgnoreCase)
            || string.Equals(blockingCode, "T1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(blockingCode, "N6", StringComparison.OrdinalIgnoreCase))
        {
            return "优先本地修代码并跑对应静态 smoke；通过后再决定是否需要部署验证远程行为。";
        }

        if (string.Equals(blockingCode, "V1", StringComparison.OrdinalIgnoreCase))
        {
            return "V1 是页面/登录态/截图证据；先本地或当前 preview 截图验证，避免为了截图证据重复部署。";
        }

        return "先运行页面给出的窄口径命令并查看诊断包；部署只用于验证远程 runtime、鉴权、容器网络或已完成的代码变更。";
    }

    private static SidecarDebugCommand? SelectExecutionCommand(
        string blockingCode,
        IReadOnlyList<SidecarDebugCommand> debugCommands)
    {
        if (string.Equals(blockingCode, "R0", StringComparison.OrdinalIgnoreCase))
        {
            return debugCommands.FirstOrDefault(x => x.Code == "managed-runtime-capacity")
                ?? debugCommands.FirstOrDefault(x => x.Code == "managed-runtime-fact-source")
                ?? debugCommands.FirstOrDefault(x => x.Code == "runtime-pool-evidence")
                ?? debugCommands.FirstOrDefault(x => x.Code == "doctor");
        }

        if (string.Equals(blockingCode, "R1", StringComparison.OrdinalIgnoreCase))
        {
            return debugCommands.FirstOrDefault(x => x.Code == "r1-dry-run")
                ?? debugCommands.FirstOrDefault(x => x.Code == "r1-apply");
        }

        if (blockingCode.StartsWith("S", StringComparison.OrdinalIgnoreCase))
        {
            return debugCommands.FirstOrDefault(x => x.Code == "provider-cycle");
        }

        return debugCommands.FirstOrDefault(x =>
                string.Equals(x.Status, "blocked", StringComparison.OrdinalIgnoreCase))
            ?? debugCommands.FirstOrDefault(x =>
                !string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase))
            ?? debugCommands.FirstOrDefault();
    }

    private static IReadOnlyList<SidecarDebugCommand> BuildDebugCommands(
        SidecarPoolDiagnostics diagnostics,
        string desiredRuntimeAdapter,
        SidecarRuntimeProfileDiagnostics? profile,
        string remoteSmokePrefix)
    {
        var r0Ready = IsR0Ready(diagnostics, desiredRuntimeAdapter);
        var r0Status = r0Ready ? "pass" : "blocked";
        var r1Ready = profile is
        {
            HasApiKey: true,
            CompatibleWithDesiredRuntimeAdapter: true
        };
        var r1Status = r1Ready ? "pass" : "blocked";
        var providerStatus = r1Ready ? "ready" : "blocked";
        var providerBlockedBy = r1Ready ? null : "R1";
        return new[]
        {
            new SidecarDebugCommand(
                "managed-runtime-capacity",
                "R0.5 CDS-managed runtime capacity",
                "sed -n '70,130p' doc/design.cds.agent.managed-runtime-fact-source.md && bash scripts/smoke-cds-agent-managed-runtime-capacity.sh",
                "只读确认顶层 blocker 是 CDS_MANAGED_RUNTIME_CAPACITY；REMOTE_HOST_AVAILABLE/SHARED_POOL_RUNNING 只能出现在 legacy fallback evidence。",
                r0Status,
                r0Ready ? null : "R0"),
            new SidecarDebugCommand(
                "managed-runtime-fact-source",
                "R0 MAP/session transport smoke",
                "sed -n '70,120p' doc/design.cds.agent.managed-runtime-fact-source.md && bash scripts/check-cds-agent-progress-consistency.sh",
                "只读确认 R0.2/R0.3/R0.4/R0V 已完成或阻塞到 capacity；SSH/image/env 仅为 operator fallback。",
                r0Status,
                r0Ready ? null : "R0"),
            new SidecarDebugCommand(
                "runtime-pool-evidence",
                "R0 runtime pool 证据",
                remoteSmokePrefix + "CDS_AGENT_RUNTIME_POOL_RUN_GOAL_AUDIT=0 CDS_AGENT_RUNTIME_POOL_UPDATE_STATUS_DOC=1 bash scripts/collect-cds-agent-runtime-pool-evidence.sh",
                "只读采集 branch-local sidecar contamination、shared-service pool running 状态和 legacy fallback 证据；不是要求用户补 SSH/image/env。",
                r0Status,
                r0Ready ? null : "R0"),
            new SidecarDebugCommand(
                "branch-isolation-dry-run",
                "Branch sidecar 清理预检",
                remoteSmokePrefix + "bash scripts/run-cds-agent-branch-isolation-repair-with-evidence.sh",
                "默认 dry-run，生成清理前后证据目录；显式 apply 前先确认候选 BuildProfile。",
                r0Status,
                r0Ready ? null : "R0"),
            new SidecarDebugCommand(
                "branch-isolation-apply-confirmed",
                "Branch sidecar 清理执行",
                remoteSmokePrefix + "SMOKE_CDS_AGENT_BRANCH_ISOLATION_APPLY=1 SMOKE_CDS_AGENT_BRANCH_ISOLATION_CONFIRM_PROFILE_ID=claude-agent-sdk-runtime-v2-prd-agent bash scripts/run-cds-agent-branch-isolation-repair-with-evidence.sh",
                "会删除已确认的 branch-local sidecar BuildProfile；必须精确匹配唯一候选 profile，执行后自动 post-check。",
                r0Status,
                r0Ready ? null : "R0 approval"),
            new SidecarDebugCommand(
                "remote-host-prepare",
                "Operator fallback remote host 预检",
                remoteSmokePrefix + "bash scripts/run-cds-agent-remote-host-pool-with-evidence.sh",
                "仅限 operator/debug fallback；默认 dry-run，不能作为普通用户路径或当前产品下一步。",
                r0Status,
                r0Ready ? null : "R0"),
            new SidecarDebugCommand(
                "doctor",
                "本地诊断",
                remoteSmokePrefix + "bash scripts/doctor-cds-agent-runtime.sh",
                "只读检查 runtime pool、默认 profile、官方模板和下一步建议。",
                "ready"),
            new SidecarDebugCommand(
                "official-sdk-boundary",
                "官方 SDK 边界",
                "bash scripts/smoke-cds-agent-official-sdk-boundary.sh",
                "本地检查默认路径仍由 claude-agent-sdk 接管 turn loop，legacy loop 只作为显式 fallback。",
                "ready"),
            new SidecarDebugCommand(
                "r1-dry-run",
                "R1 修复预检",
                remoteSmokePrefix + "bash scripts/smoke-cds-agent-r1-profile-repair.sh",
                "不写入远程状态，验证后端 R1 修复计划、模板和缺 key 保护。",
                r1Status,
                r1Ready ? null : "CDS-managed provider-switch profile/secret"),
            new SidecarDebugCommand(
                "r1-apply",
                "R1 native Anthropic test-before-promote",
                remoteSmokePrefix + "SMOKE_CDS_AGENT_ANTHROPIC_API_KEY=<sk-ant-...> bash scripts/smoke-cds-agent-r1-profile-repair.sh",
                "仅用于原生 api.anthropic.com 官方模板；DeepSeek/cc-switch/OpenRouter 走 CDS-managed provider-switch profile，不需要 smoke env key。",
                r1Status,
                r1Ready ? null : "CDS-managed provider-switch profile/secret"),
            new SidecarDebugCommand(
                "provider-cycle",
                "一个周期 provider smoke",
                remoteSmokePrefix + "SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 bash scripts/smoke-cds-agent-one-cycle.sh",
                "R1 通过后跑 S1/S2/S3 和视觉证据；会触发真实 provider 调用，复用 CDS-managed provider-switch profile/secret。",
                providerStatus,
                providerBlockedBy),
            new SidecarDebugCommand(
                "non-code-compat",
                "非代码智能体回归",
                "bash scripts/smoke-cds-agent-non-code-compatibility.sh",
                "验证 PRD/defect/literary/visual 等非代码智能体不被 CDS runtime pool 污染，并确认其他官方 SDK 候选仍是 planned-not-routable。",
                "ready")
        };
    }

    private static string BuildRemoteSmokePrefix(IConfiguration? configuration)
    {
        var host = configuration?["CdsAgent:SmokeCdsHost"]
            ?? configuration?["CDS_AGENT_SMOKE_CDS_HOST"]
            ?? Environment.GetEnvironmentVariable("CDS_AGENT_SMOKE_CDS_HOST")
            ?? string.Empty;
        host = host.Trim();
        if (string.IsNullOrWhiteSpace(host))
        {
            host = UnconfiguredRemoteSmokeHost;
        }

        return $"CDS_HOST={host.TrimEnd('/')} ";
    }

    private static SidecarRuntimeProfileRepairPlan BuildRuntimeProfileRepairPlan(
        SidecarRuntimeProfileDiagnostics? profile)
    {
        var template = InfraAgentRuntimeProfileTemplates.All.Single(x =>
            x.Id == InfraAgentRuntimeProfileTemplates.AnthropicOfficialClaudeSonnet4);
        var r1Ready = profile is
        {
            HasApiKey: true,
            CompatibleWithDesiredRuntimeAdapter: true
        };
        var state = r1Ready
            ? "ready"
            : profile == null
                ? "missing"
                : "blocked";
        var nextActions = r1Ready
            ? new[]
            {
                "运行 SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 smoke-cds-agent-official-sdk-run.sh 验证 S1。",
                "运行 SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 smoke-cds-agent-official-sdk-controls.sh 验证 S2/S3。"
            }
            : profile is { CompatibilityReasonCode: "openai-compatible-non-claude-model" or "runtime-adapter-mismatch" }
                ? new[]
                {
                    "将默认 profile 改为 claude-sdk runtime + anthropic protocol，baseUrl 指向 cc-switch 或 DeepSeek Anthropic-compatible endpoint。",
                    "复用现有 DeepSeek/OpenRouter provider secret；不要要求 Anthropic 原生 sk-ant，除非 baseUrl 是 https://api.anthropic.com。",
                    "点击“测试模型”；成功后再运行 S1/S2/S3 provider smokes。"
                }
            : new[]
            {
                "原生 Claude 可点击“准备默认 Claude 配置”，用后端 Anthropic 官方模板填充表单。",
                "通过 CDS Agent runtime profile 表单或 CDS secret 保存 provider secret，并保存为默认 runtime profile。",
                "点击“测试模型”；成功后再运行 S1/S2/S3 provider smokes。"
            };
        return new SidecarRuntimeProfileRepairPlan(
            "R1",
            state,
            profile,
            template.Id,
            template.Protocol,
            template.BaseUrl,
            template.Model,
            template.IsDefaultRecommended,
            nextActions);
    }

    private static SidecarNextCyclePlan BuildNextCyclePlan(
        SidecarRuntimeProfileDiagnostics? profile,
        SidecarRuntimeProfileRepairPlan repairPlan)
    {
        var r1Ready = profile is
        {
            HasApiKey: true,
            CompatibleWithDesiredRuntimeAdapter: true
        };
        var state = r1Ready ? "provider-smokes-required" : "profile-blocked";
        var providerRunStatus = r1Ready ? "ready-to-run" : "blocked";
        var providerBlockedBy = r1Ready ? null : "R1";
        var providerRunActions = new[]
        {
            "SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 SMOKE_CDS_AGENT_REQUIRE_COMPATIBLE=1 bash scripts/smoke-cds-agent-official-sdk-run.sh"
        };
        var providerControlActions = new[]
        {
            "SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 SMOKE_CDS_AGENT_REQUIRE_COMPATIBLE=1 bash scripts/smoke-cds-agent-official-sdk-controls.sh"
        };
        var items = new List<SidecarNextCyclePlanItem>
        {
            new(
                1,
                "N1",
                "配置 Claude Code provider-switch profile",
                "默认 CDS-managed runtime profile 应为 claude-sdk runtime + anthropic protocol；原生 Claude 用 Anthropic 官方 endpoint，DeepSeek/cc-switch 用 Anthropic-compatible gateway。",
                "runtime-status.defaultRuntimeProfile.compatibleWithDesiredRuntimeAdapter=true 且 hasApiKey=true。",
                r1Ready ? "pass" : "blocked",
                r1Ready ? null : "R1",
                r1Ready ? Array.Empty<string>() : repairPlan.NextActions),
            new(
                2,
                "N2",
                "S1 只读远程审查",
                "官方 SDK 在 CDS preview 中读取目标 repo/ref 并返回审查结论，不修改文件。",
                "smoke-cds-agent-official-sdk-run.sh 在 provider 模式下通过，并保留 assistant/repo/workspace 证据。",
                providerRunStatus,
                providerBlockedBy,
                r1Ready ? providerRunActions : Array.Empty<string>()),
            new(
                3,
                "N3",
                "S2 MAP 审批",
                "危险工具请求进入 MAP approval，拒绝后回写 SDK tool result。",
                "smoke-cds-agent-official-sdk-controls.sh 的 approval 分支通过，事件含 tool_result.source=map-tool-approval。",
                providerRunStatus,
                providerBlockedBy,
                r1Ready ? providerControlActions : Array.Empty<string>()),
            new(
                4,
                "N4",
                "S3 Stop / interrupt",
                "长任务 Stop 调到底层 Claude Agent SDK interrupt/cancel。",
                "controls smoke 的 Stop 分支通过，事件含 stop/cancel/interrupt 证据。",
                providerRunStatus,
                providerBlockedBy,
                r1Ready ? providerControlActions : Array.Empty<string>()),
            new(
                5,
                "N5",
                "V1 真实运行态视觉证据",
                "远程 /cds-agent 展示真实 run 的 session、trace、adapter、workspace、event/error。",
                "远程截图必须来自真实 session，不接受空态、mock 或仅登录页。",
                "blocked",
                r1Ready ? "S1/S2/S3" : "R1",
                Array.Empty<string>()),
            new(
                6,
                "N6",
                "非代码智能体兼容回归",
                "PRD/defect/literary/visual 不被 CDS sidecar pool 或 profile gate 阻断；候选官方 SDK 不被误标为默认可路由。",
                "scripts/smoke-cds-agent-non-code-compatibility.sh 通过；它覆盖源码扫描、构造函数反射、非代码 adapter 最小业务路径，以及 codex/openai-agents-sdk/google-adk planned-not-routable 兼容矩阵。",
                "ready-to-run",
                null,
                new[] { "bash scripts/smoke-cds-agent-non-code-compatibility.sh" })
        };
        return new SidecarNextCyclePlan(
            "official-sdk-provider-closure",
            state,
            items,
            new[]
            {
                "N1-N5 未全部有真实证据前，不宣称 CDS Agent 商业级上手即用。",
                "其他官方 SDK 候选在未补 adapter contract 和 S1/S2/S3 smokes 前保持 planned-not-routable。",
                "视觉验收必须绑定真实 sessionId/traceId/runtimeAdapter/workspace，而不是静态页面。"
            });
    }

    private static SidecarCommercialReadinessDiagnostics BuildCommercialReadiness(
        SidecarPoolDiagnostics diagnostics,
        string desiredRuntimeAdapter,
        SidecarRuntimeProfileDiagnostics? profile)
    {
        var officialInstances = CountOfficialSdkInstances(diagnostics);
        var r0Ready = IsR0Ready(diagnostics, desiredRuntimeAdapter);
        var r0NextActions = r0Ready
            ? Array.Empty<string>()
            : BuildRuntimePoolRecoveryActions(diagnostics);
        var a0Ready = string.Equals(desiredRuntimeAdapter, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
            && InfraAgentRuntimeAdapterCompatibility.All.Any(x =>
                string.Equals(x.Id, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
                && x.RoutableByDefault
                && string.Equals(x.LoopOwner, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
                && string.Equals(x.MapRole, "control-plane-only", StringComparison.OrdinalIgnoreCase)
                && x.MissingAdapterContracts.Count == 0);
        var r1Ready = profile is
        {
            HasApiKey: true,
            CompatibleWithDesiredRuntimeAdapter: true
        };
        var t1Ready = InfraAgentRuntimeProfileTemplates.All.Any(x =>
                x.CompatibleRuntimeAdapters.Contains(InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk))
            && InfraAgentRuntimeAdapterCompatibility.All.Any(x =>
                string.Equals(x.Id, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
                && string.Equals(x.Status, "default-supported", StringComparison.OrdinalIgnoreCase));
        var profileBlockReasonCode = r1Ready
            ? null
            : profile?.CompatibilityReasonCode
                ?? (profile == null
                    ? "runtime-profile-missing"
                    : !profile.HasApiKey
                        ? "runtime-profile-api-key-missing"
                        : "runtime-profile-incompatible");
        var profileBlockReason = profile?.CompatibilityReason
            ?? profile?.Warning
            ?? "create a default Claude Code provider-switch CDS-managed runtime profile with provider secret";
        var profileBlockNextActions = profile?.CompatibilityNextActions is { Count: > 0 } actions
            ? actions
            : new[] { "保存 claude-sdk runtime + anthropic protocol 的默认 CDS-managed runtime profile；原生 Anthropic 才要求 sk-ant，cc-switch/DeepSeek 使用对应 provider secret" };
        var providerStatus = r1Ready ? "unblocked" : "pending";
        var providerMessage = r1Ready
            ? "默认 profile 已兼容并带 key；可以显式开启 provider smoke 验证真实 run。"
            : $"等待 R1 通过后再运行真实 provider smoke：{profileBlockReason}";

        var gates = new List<SidecarCommercialReadinessGate>
        {
            new(
                "R0",
                "MAP/CDS runtime pool official SDK loop ownership",
                r0Ready ? "pass" : "pending",
                r0Ready
                    ? $"pool={diagnostics.HealthyCount}/{diagnostics.InstanceCount} officialInstances={officialInstances}"
                    : BuildR0BlockedMessage(diagnostics, officialInstances),
                r0NextActions),
            new(
                "A0",
                "Official SDK adapter boundary",
                a0Ready ? "pass" : "pending",
                a0Ready
                    ? "default adapter contract is claude-agent-sdk control-plane-only; legacy loop is explicit fallback"
                    : "official SDK adapter boundary is missing or has unresolved contracts",
                a0Ready ? Array.Empty<string>() : new[] { "运行 bash scripts/smoke-cds-agent-official-sdk-boundary.sh 并检查 adapter compatibility API" }),
            new(
                "R1",
                "Default runtime profile compatibility",
                r1Ready ? "pass" : "pending",
                r1Ready
                    ? "default profile can be used by claude-agent-sdk"
                    : profileBlockReason,
                r1Ready ? Array.Empty<string>() : profileBlockNextActions,
                profileBlockReasonCode),
            new(
                "T1",
                "Official template and adapter compatibility APIs",
                t1Ready ? "pass" : "pending",
                t1Ready
                    ? "template and compatibility matrix are backend-owned"
                    : "backend template or adapter compatibility matrix is missing official SDK support",
                t1Ready ? Array.Empty<string>() : new[] { "检查 runtime profile templates 与 adapter compatibility API" }),
            new("S1", "Read-only provider run", providerStatus, providerMessage,
                r1Ready ? new[] { "运行 SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 smoke-cds-agent-official-sdk-run.sh" } : profileBlockNextActions,
                profileBlockReasonCode),
            new("S2", "MAP tool approval provider run", providerStatus, providerMessage,
                r1Ready ? new[] { "运行 SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 smoke-cds-agent-official-sdk-controls.sh" } : profileBlockNextActions,
                profileBlockReasonCode),
            new("S3", "Stop / interrupt provider run", providerStatus, providerMessage,
                r1Ready ? new[] { "运行 SMOKE_CDS_AGENT_ALLOW_PROVIDER_CALL=1 smoke-cds-agent-official-sdk-controls.sh" } : profileBlockNextActions,
                profileBlockReasonCode)
        };
        var passed = gates.Count(x => string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase));
        var pending = gates
            .Where(x => !string.Equals(x.Status, "pass", StringComparison.OrdinalIgnoreCase))
            .Select(x => $"{x.Code}: {x.Message}")
            .ToArray();
        var overall = passed == gates.Count
            ? "ready-for-visual-evidence"
            : !r0Ready
                ? "runtime-pool-blocked"
                : r1Ready
                    ? "provider-smokes-required"
                    : "profile-blocked";
        return new SidecarCommercialReadinessDiagnostics(overall, passed, gates.Count, gates, pending);
    }

    private static int CountOfficialSdkInstances(SidecarPoolDiagnostics diagnostics)
    {
        return diagnostics.Instances.Count(x =>
            string.Equals(x.LoopOwner, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
            || x.SdkLoopEnabled == true
            || IsCdsManagedRuntimeInstance(x));
    }

    private static bool IsR0Ready(SidecarPoolDiagnostics diagnostics, string desiredRuntimeAdapter)
    {
        return diagnostics.InstanceCount > 0
            && CountOfficialSdkInstances(diagnostics) > 0
            && string.Equals(desiredRuntimeAdapter, InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk, StringComparison.OrdinalIgnoreCase)
            && (diagnostics.HealthyCount > 0 || IsBlockedOnlyByR1ProviderKey(diagnostics));
    }

    private static bool IsCdsManagedRuntimeInstance(SidecarInstanceDiagnostics instance)
    {
        return string.Equals(instance.Source, "cds-pairing", StringComparison.OrdinalIgnoreCase)
            || instance.Name.Contains("cds-pairing", StringComparison.OrdinalIgnoreCase)
            || instance.Name.Contains("shared-sidecar-pool", StringComparison.OrdinalIgnoreCase)
            || instance.Tags.Any(tag => tag.Contains("cds-managed-runtime", StringComparison.OrdinalIgnoreCase)
                || tag.Contains("claude-agent-sdk", StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsBlockedOnlyByR1ProviderKey(SidecarPoolDiagnostics diagnostics)
    {
        return diagnostics.Instances.Any(instance =>
            IsCdsManagedRuntimeInstance(instance)
            && (
                instance.AnthropicKeyConfigured == false
                || instance.ProviderKeyRequiredForReady == true
                || ContainsProviderKeyBlocker(instance.Error)
                || (instance.ReadyzBlockers?.Any(ContainsProviderKeyBlocker) ?? false)
                || (instance.ReadyzNextActions?.Any(ContainsProviderKeyBlocker) ?? false)));
    }

    private static bool ContainsProviderKeyBlocker(string? value)
    {
        return !string.IsNullOrWhiteSpace(value)
            && (value.Contains("ANTHROPIC_API_KEY", StringComparison.OrdinalIgnoreCase)
                || value.Contains("anthropicKey", StringComparison.OrdinalIgnoreCase));
    }

    private static string BuildR0BlockedMessage(SidecarPoolDiagnostics diagnostics, int officialInstances)
    {
        var metrics = diagnostics.DiscoveryMetrics;
        var parts = new List<string>
        {
            "CDS_MANAGED_RUNTIME_CAPACITY=missing",
            $"instanceCount={diagnostics.InstanceCount}",
            $"healthyCount={diagnostics.HealthyCount}",
            $"officialInstances={officialInstances}"
        };
        if (metrics?.RunningBranchServiceCount is int runningBranchServices)
        {
            parts.Add($"runningBranchServiceCount={runningBranchServices}");
        }
        if (metrics?.RuntimeBranchServiceCount is int runtimeBranchServices)
        {
            parts.Add($"runtimeBranchServiceCount={runtimeBranchServices}");
        }
        if (metrics?.EmptyEndpoints is int emptyEndpoints)
        {
            parts.Add($"emptyEndpoints={emptyEndpoints}");
        }
        parts.Add("next=R0.7 CDS-managed runtime live apply before any deploy or fallback handoff");
        return string.Join(" ", parts);
    }

    private static IReadOnlyList<string> BuildRuntimePoolRecoveryActions(SidecarPoolDiagnostics diagnostics)
    {
        var actions = new List<string>
        {
            "先查看 doc/design.cds.agent.managed-runtime-fact-source.md，把 R0 fact source 收口为 CDS_MANAGED_RUNTIME_CAPACITY。",
            "运行 bash scripts/smoke-cds-agent-managed-runtime-capacity.sh，确认 runtime-status/progress/audit 顶层不把 remote host/env/image 当产品 gate。",
            "运行 CDS_AGENT_RUNTIME_POOL_RUN_GOAL_AUDIT=0 bash scripts/collect-cds-agent-runtime-pool-evidence.sh，得到 branch-local sidecar、shared pool running 和 legacy fallback 的同一份证据。",
            "如果 evidence 显示 branch-local sidecar contamination，先用 scripts/run-cds-agent-branch-isolation-repair-with-evidence.sh dry-run 确认候选 BuildProfile，再按审批执行清理。",
            "执行 branch isolation apply 时必须设置 SMOKE_CDS_AGENT_BRANCH_ISOLATION_CONFIRM_PROFILE_ID=claude-agent-sdk-runtime-v2-prd-agent，避免误删其它 BuildProfile。",
            "如果 evidence 显示 remote host missing，只把它归入 operator/debug fallback；不要把 SSH/image/env 暴露成普通用户产品下一步。",
            "CDS-managed runtime pool 恢复 running official SDK instance 后，再重跑 MAP R0/S1/S2/S3/one-cycle。"
        };
        if (diagnostics.NextActions is { Count: > 0 })
        {
            actions.AddRange(diagnostics.NextActions.Take(3));
        }
        return actions;
    }

    private async Task<SidecarRuntimeProfileDiagnostics?> ResolveDefaultRuntimeProfileDiagnosticsAsync(
        string userId,
        string desiredRuntimeAdapter,
        CancellationToken ct)
    {
        var profiles = await _runtimeProfiles!.ListAsync(userId, ct);
        var selected = profiles.FirstOrDefault(x => x.IsDefault) ?? profiles.FirstOrDefault();
        if (selected == null) return null;

        var compatibility = InfraAgentRuntimeProfileCompatibility.AnalyzeForDesiredRuntimeAdapter(
            desiredRuntimeAdapter,
            selected.Runtime,
            selected.Protocol,
            selected.Model);
        var warning = compatibility.Compatible
            ? null
            : compatibility.Reason;
        return new SidecarRuntimeProfileDiagnostics(
            selected.Id,
            selected.Name,
            selected.Runtime,
            selected.Protocol,
            selected.Model,
            selected.HasApiKey,
            selected.IsDefault,
            compatibility.Compatible,
            warning,
            compatibility.ReasonCode,
            compatibility.Reason,
            compatibility.NextActions);
    }

    private static IReadOnlyList<string>? MergeNextActions(
        IReadOnlyList<string>? current,
        SidecarRuntimeProfileDiagnostics? profile)
    {
        if (profile?.CompatibleWithDesiredRuntimeAdapter != false || string.IsNullOrWhiteSpace(profile.Warning))
        {
            return current;
        }

        var result = new List<string>(current ?? Array.Empty<string>());
        result.AddRange(profile.CompatibilityNextActions ?? Array.Empty<string>());
        result.Add("为 Claude Agent SDK 路径选择 Claude/Anthropic 兼容 runtime profile，或将该任务改走普通 OpenAI-compatible gateway");
        return result.Distinct().ToArray();
    }

    [HttpGet]
    public async Task<IActionResult> List([FromQuery] int limit, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        var items = await _service.ListAsync(userId, limit, ct);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    [HttpGet("project-source")]
    public async Task<IActionResult> ProjectSource([FromQuery] string connectionId, CancellationToken ct)
    {
        try
        {
            var providers = await _service.ListRuntimeProvidersAsync(this.GetRequiredUserId(), connectionId, ct);
            var sdk = providers.FirstOrDefault(p => p.Id == InfraAgentRuntimes.ClaudeSdk
                && p.WorkloadKinds.Contains(InfraAgentWorkloadKinds.RepositoryChange));
            return Ok(ApiResponse<object>.Ok(new { gitRepository = sdk?.GitRepository,
                gitRef = sdk?.GitRef, available = sdk?.Selectable == true }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode,
                ex.ErrorCode == InfraAgentSessionErrorCodes.CdsProjectNotFound
                    ? "CDS 找不到这条连接绑定的项目。请管理员核对原项目和运行池绑定后重试。"
                    : "暂时无法读取项目，请检查 CDS 授权后重试。"));
        }
    }

    [HttpGet("archived")]
    public async Task<IActionResult> Archived([FromQuery] int limit, CancellationToken ct)
    {
        var items = await _service.ListArchivedAsync(this.GetRequiredUserId(), limit, ct);
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    [HttpPost("{id}/restore")]
    public async Task<IActionResult> Restore(string id, CancellationToken ct)
    {
        var item = await _service.RestoreAsync(this.GetRequiredUserId(), id, ct);
        if (item == null) return NotFound(ApiResponse<object>.Fail(
            InfraAgentSessionErrorCodes.SessionNotFound, "找不到这条对话，请刷新归档列表后重试。"));
        return Ok(ApiResponse<object>.Ok(new { item }));
    }

    [HttpGet("sla-dashboard")]
    public async Task<IActionResult> SlaDashboard([FromQuery] int days = 7, CancellationToken ct = default)
    {
        var userId = this.GetRequiredUserId();
        var dashboard = await _service.GetSlaDashboardAsync(userId, days, ct);
        return Ok(ApiResponse<object>.Ok(new { dashboard }));
    }

    [HttpGet("schedule-dashboard")]
    public async Task<IActionResult> ScheduleDashboard([FromQuery] int days = 14, CancellationToken ct = default)
    {
        var userId = this.GetRequiredUserId();
        var dashboard = await _service.GetScheduleDashboardAsync(userId, days, ct);
        return Ok(ApiResponse<object>.Ok(new { dashboard }));
    }

    [HttpGet("governance-dashboard")]
    public async Task<IActionResult> GovernanceDashboard(CancellationToken ct = default)
    {
        var userId = this.GetRequiredUserId();
        var dashboard = await _service.GetGovernanceDashboardAsync(userId, ct);
        return Ok(ApiResponse<object>.Ok(new { dashboard }));
    }

    [HttpPost]
    public async Task<IActionResult> Create([FromBody] CreateInfraAgentSessionRequest req, CancellationToken ct)
    {
        if (req == null)
        {
            return BadRequest(ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.ConnectionIdRequired,
                "请求体不能为空"));
        }

        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.CreateAsync(userId, req, ct);
            return StatusCode(StatusCodes.Status201Created, ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> Get(string id, CancellationToken ct, [FromQuery] bool includeSavedDraft = false)
    {
        var userId = this.GetRequiredUserId();
        var (item, savedDraft) = includeSavedDraft
            ? await _service.OpenProjectSessionAsync(userId, id, ct)
            : (await _service.GetAsync(userId, id, ct), (ProjectDraftView?)null);
        if (item == null)
        {
            return NotFound(ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.SessionNotFound,
                "会话不存在"));
        }

        if (savedDraft != null) return Ok(ApiResponse<object>.Ok(new { item, savedDraft }));
        return Ok(ApiResponse<object>.Ok(new { item }));
    }

    [HttpGet("{id}/project-draft")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public Task<IActionResult> GetProjectDraft(string id, CancellationToken ct, [FromQuery] bool preferSaved = false) =>
        ReviewProject(id, null, ct, preferSaved);

    [HttpGet("{id}/project-draft/files")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> DownloadProjectDraft(string id, [FromQuery] string revision, CancellationToken ct)
    {
        try
        {
            var bytes = await _service.DownloadProjectDraftAsync(this.GetRequiredUserId(), id, revision, ct);
            return File(bytes, "application/zip", $"draft-{revision[..8]}.zip");
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/project-draft/sync-base")]
    public async Task<IActionResult> SyncProjectBase(string id, [FromBody] ProjectBaseSync request, CancellationToken ct)
    {
        try
        {
            var item = await _service.SyncProjectBaseAsync(this.GetRequiredUserId(), id, request, ct);
            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    public sealed class ProjectPoolPermission
    {
        public required string DeploymentKey { get; init; }
    }

    [HttpPut("project-pool-access/{id}")]
    [RequestSizeLimit(2048)]
    public Task<IActionResult> GrantPoolAccess(string id, [FromBody] ProjectPoolPermission request,
        [FromServices] IAdminPermissionService permissions, CancellationToken ct)
        => ChangePoolAccess(id, request.DeploymentKey ?? "", permissions, ct);

    [HttpDelete("project-pool-access/{id}")]
    public Task<IActionResult> RemovePoolAccess(string id, [FromServices] IAdminPermissionService permissions, CancellationToken ct)
        => ChangePoolAccess(id, null, permissions, ct);

    private async Task<IActionResult> ChangePoolAccess(string id, string? key, IAdminPermissionService permissions, CancellationToken ct)
    {
        if (!FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)) return Forbid();
        var userId = this.GetRequiredUserId();
        var grants = await permissions.GetEffectivePermissionsAsync(userId, User.HasClaim("isRoot", "1"), ct);
        if (!grants.Contains(AdminPermissionCatalog.Super)) return Forbid();
        try
        {
            await _service.SetProjectPoolAccessAsync(userId, id, key, ct);
            return Ok(ApiResponse<object>.Ok(new { enabled = key != null }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/project-draft/recycle")]
    public Task<IActionResult> RecycleProject(string id, [FromBody] ProjectApproval request, CancellationToken ct)
        => RecoverDraft(id, request, ct, checkOnly: false);

    // 单独的核对路由，旧版本即使收到轮询也不会误触发部署。
    [HttpPost("{id}/project-draft/recycle/check")]
    public Task<IActionResult> CheckProjectRecovery(string id, [FromBody] ProjectApproval request, CancellationToken ct)
        => RecoverDraft(id, request, ct, checkOnly: true);

    private async Task<IActionResult> RecoverDraft(string id, ProjectApproval request, CancellationToken ct, bool checkOnly)
    {
        try
        {
            var item = await _service.RecycleProjectAsync(this.GetRequiredUserId(), id, request, ct, checkOnly);
            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex) when (ex.ErrorCode == "project_recycle_pending")
        {
            return Accepted(ApiResponse<object>.Ok(new { pending = true }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/project-draft/preview")]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    public async Task<IActionResult> CheckProjectPreview(string id, [FromQuery] string commit, CancellationToken ct)
    {
        try
        {
            var result = await _service.CheckProjectPreviewAsync(this.GetRequiredUserId(), id, commit, ct);
            return Ok(ApiResponse<ProjectPreviewStatus>.Ok(result));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/project-draft/approve")]
    public Task<IActionResult> ApproveProjectDraft(string id, [FromBody] ProjectApproval approval, CancellationToken ct)
        => approval == null ? Task.FromResult<IActionResult>(BadRequest(ApiResponse<object>.Fail(
            "project_approval_missing", "请重新核对草稿后再批准。"))) : ReviewProject(id, approval, ct);

    private async Task<IActionResult> ReviewProject(string id, ProjectApproval? approval, CancellationToken ct,
        bool preferSaved = false)
    {
        try
        {
            var userId = this.GetRequiredUserId();
            var item = approval != null ? await _service.ProjectDraftAsync(userId, id, approval, ct)
                : preferSaved ? await _service.OpenProjectDraftAsync(userId, id, ct)
                : await _service.InspectProjectDraftAsync(userId, id, ct);
            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/start")]
    public async Task<IActionResult> Start(string id, [FromBody] StartInfraAgentSessionRequest? req, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.StartAsync(userId, id, req ?? new StartInfraAgentSessionRequest(null, null), ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(
                ex.ErrorCode,
                ex.Message,
                traceId: await ResolveTraceIdSafeAsync(userId, id, ct),
                requestId: HttpContext.TraceIdentifier,
                source: $"{ControllerSource}.start",
                elapsedMs: sw.ElapsedMilliseconds));
        }
        catch (Exception ex)
        {
            return StatusCode(StatusCodes.Status500InternalServerError, ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.CdsRequestFailed,
                ex.Message,
                traceId: await ResolveTraceIdSafeAsync(userId, id, ct),
                requestId: HttpContext.TraceIdentifier,
                source: $"{ControllerSource}.start",
                elapsedMs: sw.ElapsedMilliseconds));
        }
    }

    [HttpPost("{id}/messages")]
    public async Task<IActionResult> SendMessage(string id, [FromBody] SendInfraAgentMessageRequest req, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        if (req == null)
        {
            return BadRequest(ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.MessageContentRequired,
                "请求体不能为空",
                requestId: HttpContext.TraceIdentifier,
                source: $"{ControllerSource}.messages",
                elapsedMs: sw.ElapsedMilliseconds));
        }

        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.SendMessageAsync(userId, id, req, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(
                ex.ErrorCode,
                ex.Message,
                traceId: await ResolveTraceIdSafeAsync(userId, id, ct),
                requestId: HttpContext.TraceIdentifier,
                source: $"{ControllerSource}.messages",
                elapsedMs: sw.ElapsedMilliseconds));
        }
        catch (Exception ex)
        {
            return StatusCode(StatusCodes.Status500InternalServerError, ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.CdsRequestFailed,
                ex.Message,
                traceId: await ResolveTraceIdSafeAsync(userId, id, ct),
                requestId: HttpContext.TraceIdentifier,
                source: $"{ControllerSource}.messages",
                elapsedMs: sw.ElapsedMilliseconds));
        }
    }

    /// <summary>把文本文件注入 agent 工作区（path 1 文件注入接缝 v1，复用 CDS files 端点）。</summary>
    [HttpPost("{id}/inject-files")]
    public async Task<IActionResult> InjectFiles(string id, [FromBody] InjectWorkspaceFilesRequest? req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        if (req?.Files == null || req.Files.Count == 0)
        {
            return BadRequest(ApiResponse<object>.Fail(InfraAgentSessionErrorCodes.MessageContentRequired, "files 不能为空"));
        }
        try
        {
            var inputs = req.Files
                .Where(f => !string.IsNullOrWhiteSpace(f.Path))
                .Select(f => new InfraAgentWorkspaceFileInput(f.Path!.Trim(), f.Content ?? string.Empty))
                .ToList();
            var ok = await _service.InjectWorkspaceFilesAsync(userId, id, inputs, ct);
            return Ok(ApiResponse<object>.Ok(new { injected = ok, count = inputs.Count }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
        catch (Exception ex)
        {
            return StatusCode(StatusCodes.Status502BadGateway,
                ApiResponse<object>.Fail(InfraAgentSessionErrorCodes.CdsRequestFailed, ex.Message));
        }
    }

    [HttpPost("{id}/stop")]
    public async Task<IActionResult> Stop(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.StopAsync(userId, id, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/archive")]
    public async Task<IActionResult> Archive(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.ArchiveAsync(userId, id, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/collect-artifacts")]
    public async Task<IActionResult> CollectArtifacts(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.CollectArtifactsAsync(userId, id, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/trace-bundle")]
    public async Task<IActionResult> TraceBundle(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var bundle = await _service.GetTraceBundleAsync(userId, id, ct);
            if (bundle == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { bundle }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/run-readonly-checks")]
    public async Task<IActionResult> RunReadonlyChecks(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.RunReadonlyChecksAsync(userId, id, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/capture-browser-snapshot")]
    public async Task<IActionResult> CaptureBrowserSnapshot(string id, [FromBody] BrowserSnapshotRequest? req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.CaptureBrowserSnapshotAsync(
                userId,
                id,
                req ?? new BrowserSnapshotRequest(null, null),
                ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/browser-actions")]
    public async Task<IActionResult> RunBrowserAction(string id, [FromBody] BrowserActionRequest? req, CancellationToken ct)
    {
        if (req == null)
        {
            return BadRequest(ApiResponse<object>.Fail(
                "browser_action_required",
                "请求体不能为空"));
        }

        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.RunBrowserActionAsync(userId, id, req, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/tool-approval-requests")]
    public async Task<IActionResult> RequestToolApproval(string id, [FromBody] CreateToolApprovalRequest? req, CancellationToken ct)
    {
        if (req == null)
        {
            return BadRequest(ApiResponse<object>.Fail(
                "tool_approval_request_required",
                "请求体不能为空"));
        }

        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.RequestToolApprovalAsync(userId, id, req, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/manual-takeover")]
    public async Task<IActionResult> ManualTakeover(string id, [FromBody] ManualTakeoverRequest? req, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.SetManualTakeoverAsync(userId, id, req ?? new ManualTakeoverRequest(true, null), ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpPost("{id}/manual-inputs")]
    public async Task<IActionResult> ManualInput(string id, [FromBody] ManualInputRequest? req, CancellationToken ct)
    {
        if (req == null)
        {
            return BadRequest(ApiResponse<object>.Fail(
                InfraAgentSessionErrorCodes.MessageContentRequired,
                "请求体不能为空"));
        }

        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.AddManualInputAsync(userId, id, req, ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/events")]
    public async Task<IActionResult> ListEvents(
        string id,
        [FromQuery] long afterSeq,
        [FromQuery] int limit,
        CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var items = await _service.ListEventsAsync(userId, id, afterSeq, limit, ct);
            return Ok(ApiResponse<object>.Ok(new { items }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/messages")]
    public async Task<IActionResult> ListMessages(
        string id,
        [FromQuery] int limit,
        CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var items = await _service.ListMessagesAsync(userId, id, limit, ct);
            return Ok(ApiResponse<object>.Ok(new { items }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/stream")]
    public async Task Stream(string id, [FromQuery] long afterSeq, [FromQuery] int limit, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-cache, no-transform";
        Response.Headers.Connection = "keep-alive";
        Response.ContentType = "text/event-stream; charset=utf-8";

        var userId = this.GetRequiredUserId();
        var pageLimit = Math.Clamp(limit <= 0 ? 500 : limit, 1, 500);
        var cursor = afterSeq;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var items = await _service.ListEventsAsync(userId, id, cursor, pageLimit, ct);
                if (items.Count == 0)
                {
                    await Response.WriteAsync($": keepalive {DateTimeOffset.UtcNow:O}\n\n", ct);
                    await Response.Body.FlushAsync(ct);
                    await Task.Delay(TimeSpan.FromSeconds(2), ct);
                    continue;
                }

                foreach (var evt in items)
                {
                    await Response.WriteAsync($"id: {evt.Seq}\n", ct);
                    await Response.WriteAsync($"event: {evt.Type}\n", ct);
                    await Response.WriteAsync($"data: {evt.PayloadJson}\n\n", ct);
                    cursor = Math.Max(cursor, evt.Seq);
                }

                await Response.Body.FlushAsync(ct);
                if (items.Count < pageLimit)
                {
                    await Task.Delay(TimeSpan.FromMilliseconds(500), ct);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Client disconnected.
        }
        catch (InfraAgentSessionException ex)
        {
            await Response.WriteAsync("event: error\n", ct);
            await Response.WriteAsync($"data: {{\"code\":\"{ex.ErrorCode}\",\"message\":\"{ex.Message}\"}}\n\n", ct);
        }
    }

    [HttpPost("{id}/tool-approvals/{approvalId}")]
    public async Task<IActionResult> ApproveTool(
        string id,
        string approvalId,
        [FromBody] ToolApprovalRequest req,
        CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var item = await _service.ApproveToolAsync(userId, id, approvalId, req ?? new ToolApprovalRequest("deny"), ct);
            if (item == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { item }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    [HttpGet("{id}/logs")]
    public async Task<IActionResult> Logs(string id, CancellationToken ct)
    {
        var userId = this.GetRequiredUserId();
        try
        {
            var logs = await _service.GetLogsAsync(userId, id, ct);
            if (logs == null)
            {
                return NotFound(ApiResponse<object>.Fail(
                    InfraAgentSessionErrorCodes.SessionNotFound,
                    "会话不存在"));
            }

            return Ok(ApiResponse<object>.Ok(new { logs }));
        }
        catch (InfraAgentSessionException ex)
        {
            return StatusCode(ex.HttpStatus, ApiResponse<object>.Fail(ex.ErrorCode, ex.Message));
        }
    }

    private async Task<string?> ResolveTraceIdSafeAsync(string userId, string id, CancellationToken ct)
    {
        try
        {
            return (await _service.GetAsync(userId, id, ct))?.TraceId;
        }
        catch
        {
            return null;
        }
    }
}

public sealed class InjectWorkspaceFilesRequest
{
    public List<InjectWorkspaceFileItem>? Files { get; set; }
}

public sealed class InjectWorkspaceFileItem
{
    public string? Path { get; set; }
    public string? Content { get; set; }
}
