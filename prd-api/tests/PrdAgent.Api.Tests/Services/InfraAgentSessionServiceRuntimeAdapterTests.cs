using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AgentRuntime;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Shouldly;
using System.Text.Json;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentSessionServiceRuntimeAdapterTests
{
    [Fact]
    public async Task RuntimeCancelFailure_ShouldBeLoggedWithoutBlockingSessionCleanup()
    {
        Exception? logged = null;

        var result = await InfraAgentSessionService.RunBestEffortRuntimeCancelAsync(
            () => throw new InvalidOperationException("runtime cancel rejected"),
            ex => logged = ex);

        result.ShouldBeNull();
        logged.ShouldBeOfType<InvalidOperationException>();
    }

    [Fact]
    public async Task RuntimeCancelSuccess_ShouldRemainObservable()
    {
        var expected = new InfraAgentRuntimeCancelResult(true, AdapterKind: "open-design");

        var result = await InfraAgentSessionService.RunBestEffortRuntimeCancelAsync(
            () => Task.FromResult(expected),
            _ => throw new InvalidOperationException("failure callback must not run"));

        result.ShouldBeSameAs(expected);
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Idle, true)]
    [InlineData(InfraAgentSessionStatuses.Stopped, true)]
    [InlineData(InfraAgentSessionStatuses.Failed, false)]
    [InlineData(InfraAgentSessionStatuses.Running, false)]
    public void CdsFollowWaitsForDetailedErrorAfterFailedStatus(string status, bool expected)
    {
        Assert.Equal(expected, InfraAgentSessionService.ShouldEndCdsFollowOnStatus(status));
    }

    [Fact]
    public void WorkspaceTransferRequest_ShouldSerializeWithTheCdsCamelCaseContract()
    {
        var transfer = new InfraAgentWorkspaceTransferRequest(
            "map-design-workspace-v1",
            "https://map.example/workspace/input",
            "input-sha",
            "https://map.example/workspace/result",
            "short-transfer-ticket",
            "base-revision",
            1024,
            2048,
            ["index.html", "manifest.json"]);

        using var document = JsonDocument.Parse(JsonSerializer.Serialize(new { workspaceTransfer = transfer }));
        var payload = document.RootElement.GetProperty("workspaceTransfer");

        payload.GetProperty("schemaVersion").GetString().ShouldBe("map-design-workspace-v1");
        payload.GetProperty("inputPackageUrl").GetString().ShouldBe("https://map.example/workspace/input");
        payload.GetProperty("inputSha256").GetString().ShouldBe("input-sha");
        payload.GetProperty("resultCommitUrl").GetString().ShouldBe("https://map.example/workspace/result");
        payload.GetProperty("transferToken").GetString().ShouldBe("short-transfer-ticket");
        payload.GetProperty("baseRevision").GetString().ShouldBe("base-revision");
        payload.GetProperty("maxInputBytes").GetInt64().ShouldBe(1024);
        payload.GetProperty("maxOutputBytes").GetInt64().ShouldBe(2048);
        payload.GetProperty("allowedOutputPaths")[0].GetString().ShouldBe("index.html");
        payload.GetProperty("continuingRun").GetBoolean().ShouldBeFalse();
        payload.TryGetProperty("previousImageDigest", out _).ShouldBeFalse();
        payload.TryGetProperty("SchemaVersion", out _).ShouldBeFalse();

        var digest = $"sha256:{new string('a', 64)}";
        var continuation = transfer with { ContinuingRun = true, PreviousImageDigest = digest };
        using var continued = JsonDocument.Parse(JsonSerializer.Serialize(continuation));
        continued.RootElement.GetProperty("continuingRun").GetBoolean().ShouldBeTrue();
        continued.RootElement.GetProperty("previousImageDigest").GetString().ShouldBe(digest);

        using var legacy = JsonDocument.Parse(JsonSerializer.Serialize(continuation with { PreviousImageDigest = null }));
        legacy.RootElement.GetProperty("continuingRun").GetBoolean().ShouldBeTrue();
        legacy.RootElement.TryGetProperty("previousImageDigest", out _).ShouldBeFalse();
    }

    [Fact]
    public void WorkspaceStartReceipt_ShouldPreserveTheActualFixedImageDigest()
    {
        var digest = $"sha256:{new string('a', 64)}";
        using var response = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            runtimeImage = $"ghcr.io/example/open-design@{digest}"
        }));

        InfraAgentSessionService.ReadCdsWorkspaceImageDigest(response.RootElement).ShouldBe(digest);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("ghcr.io/example/open-design:latest")]
    [InlineData("ghcr.io/example/open-design@sha256:invalid")]
    public void WorkspaceStartReceipt_ShouldLeaveAnUnconfirmedImageUnknown(string? runtimeImage)
    {
        using var response = JsonDocument.Parse(JsonSerializer.Serialize(new { runtimeImage }));

        InfraAgentSessionService.ReadCdsWorkspaceImageDigest(response.RootElement).ShouldBeNull();
    }

    [Fact]
    public void ResolveSidecarRuntimeAdapter_ShouldPreferOfficialSdkByDefault()
    {
        var previous = Environment.GetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER");
        try
        {
            Environment.SetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER", null);

            InfraAgentRuntimeAdapterDefaults.ResolveSidecarRuntimeAdapter().ShouldBe("claude-agent-sdk");
        }
        finally
        {
            Environment.SetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER", previous);
        }
    }

    [Fact]
    public void ResolveSidecarRuntimeAdapter_ShouldAllowExplicitLegacyOverride()
    {
        var previous = Environment.GetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER");
        try
        {
            Environment.SetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER", "legacy-sidecar");

            InfraAgentRuntimeAdapterDefaults.ResolveSidecarRuntimeAdapter().ShouldBe("legacy-sidecar");
        }
        finally
        {
            Environment.SetEnvironmentVariable("INFRA_AGENT_SIDECAR_RUNTIME_ADAPTER", previous);
        }
    }

    [Theory]
    [InlineData("claude-agent-sdk", "openai-compatible", "deepseek/deepseek-v4-pro", false)]
    [InlineData("claude-agent-sdk", "anthropic", "claude-sonnet-4-5", true)]
    [InlineData("claude-agent-sdk", "openai-compatible", "anthropic/claude-sonnet-4-5", true)]
    [InlineData("legacy-sidecar", "openai-compatible", "deepseek/deepseek-v4-pro", true)]
    public void RuntimeProfileCompatibility_ShouldGateOfficialClaudeAgentSdkProfiles(
        string desiredRuntimeAdapter,
        string protocol,
        string model,
        bool expected)
    {
        InfraAgentRuntimeProfileCompatibility.IsCompatibleWithDesiredRuntimeAdapter(
                desiredRuntimeAdapter,
                protocol,
                model)
            .ShouldBe(expected);
    }

    [Fact]
    public void RuntimeProfileCompatibility_ShouldExplainOpenAiCompatibleNonClaudeBlock()
    {
        var decision = InfraAgentRuntimeProfileCompatibility.AnalyzeForDesiredRuntimeAdapter(
            "claude-agent-sdk",
            "openai-compatible",
            "deepseek/deepseek-v4-pro");

        decision.Compatible.ShouldBeFalse();
        decision.ReasonCode.ShouldBe("openai-compatible-non-claude-model");
        decision.Reason.ShouldContain("claude-agent-sdk");
        decision.NextActions.ShouldContain(x => x.Contains("cc-switch/DeepSeek", StringComparison.Ordinal));
        decision.NextActions.ShouldContain(x => x.Contains("raw OpenAI-compatible", StringComparison.Ordinal));
    }

    [Fact]
    public async Task SidecarRuntimeAdapter_ShouldForwardWorkspaceContext()
    {
        var router = new CapturingSidecarRouter();
        var adapter = new SidecarRuntimeAdapter(router);
        var request = new InfraAgentRuntimeRunRequest
        {
            RunId = "run-1",
            MapSessionId = "session-1",
            TraceId = "trace-1",
            WorkspaceRoot = "/workspace/prd_agent",
            GitRepository = "inernoro/prd_agent",
            GitRef = "codex/cds-agent-workbench-ui",
            RuntimeAdapter = "claude-agent-sdk"
        };

        await foreach (var _ in adapter.RunStreamAsync(request, CancellationToken.None))
        {
        }

        router.LastRequest.ShouldNotBeNull();
        router.LastRequest.MapSessionId.ShouldBe("session-1");
        router.LastRequest.TraceId.ShouldBe("trace-1");
        router.LastRequest.WorkspaceRoot.ShouldBe("/workspace/prd_agent");
        router.LastRequest.GitRepository.ShouldBe("inernoro/prd_agent");
        router.LastRequest.GitRef.ShouldBe("codex/cds-agent-workbench-ui");
        router.LastRequest.RuntimeAdapter.ShouldBe("claude-agent-sdk");
    }

    [Fact]
    public async Task SidecarRuntimeAdapter_ShouldPreserveOfficialProviderKeyError()
    {
        var content = """
        {
          "adapter": "claude-agent-sdk",
          "providerKeyMode": "runtime-profile-or-env",
          "nextActions": [
            "select or create a MAP runtime profile with a valid provider apiKey"
          ]
        }
        """;
        var router = new CapturingSidecarRouter(new SidecarEvent
        {
            Type = SidecarEventType.Error,
            ErrorCode = "provider_key_missing",
            Message = "ANTHROPIC_API_KEY is required",
            Content = content,
            SidecarName = "official-sidecar-1"
        });
        var adapter = new SidecarRuntimeAdapter(router);

        var events = new List<InfraAgentRuntimeEvent>();
        await foreach (var ev in adapter.RunStreamAsync(
            new InfraAgentRuntimeRunRequest
            {
                RunId = "run-provider-key",
                RuntimeAdapter = "claude-agent-sdk"
            },
            CancellationToken.None))
        {
            events.Add(ev);
        }

        var error = events.Single();
        error.Type.ShouldBe(InfraAgentRuntimeEventType.Error);
        error.ErrorCode.ShouldBe("provider_key_missing");
        error.Message.ShouldBe("ANTHROPIC_API_KEY is required");
        error.Content.ShouldBe(content);
        error.RuntimeInstanceName.ShouldBe("official-sidecar-1");
        error.Source.ShouldBe("sidecar-runtime-adapter");

        using var doc = JsonDocument.Parse(error.Content!);
        doc.RootElement.GetProperty("adapter").GetString().ShouldBe("claude-agent-sdk");
        doc.RootElement.GetProperty("nextActions")[0].GetString().ShouldBe("select or create a MAP runtime profile with a valid provider apiKey");
    }

    [Fact]
    public async Task SidecarRuntimeAdapter_ShouldPreserveLocalApprovalSourceForToolUse()
    {
        var router = new CapturingSidecarRouter(new SidecarEvent
        {
            Type = SidecarEventType.ToolUse,
            RawType = "tool_use",
            ToolName = "Edit",
            ToolUseId = "toolu-1",
            SidecarName = "official-sidecar-1"
        });
        var adapter = new SidecarRuntimeAdapter(router);

        var events = new List<InfraAgentRuntimeEvent>();
        await foreach (var ev in adapter.RunStreamAsync(
            new InfraAgentRuntimeRunRequest
            {
                RunId = "run-tool-use",
                RuntimeAdapter = "claude-agent-sdk"
            },
            CancellationToken.None))
        {
            events.Add(ev);
        }

        var toolUse = events.Single();
        toolUse.Type.ShouldBe(InfraAgentRuntimeEventType.ToolUse);
        toolUse.Source.ShouldBe("claude-sdk-sidecar");
    }

    [Fact]
    public void BuildRuntimeErrorStatus_ShouldClassifyProviderKeyMissingAsConfigIssue()
    {
        var status = InfraAgentSessionService.BuildRuntimeErrorStatus(
            "provider_key_missing",
            "ANTHROPIC_API_KEY is required",
            """
            {"nextActions":["select or create a MAP runtime profile with a valid provider apiKey"]}
            """);

        status.Retryable.ShouldBeFalse();
        status.RecoveryKind.ShouldBe("provider_config");
        status.SessionError.ShouldBe("Claude SDK sidecar 执行失败(provider_key_missing)：ANTHROPIC_API_KEY is required");
        status.NextActions.ShouldContain("select or create a MAP runtime profile with a valid provider apiKey");
    }

    [Fact]
    public void BuildRuntimeErrorStatus_ShouldClassifyNonRetryableWorkspaceConfigErrors()
    {
        var status = InfraAgentSessionService.BuildRuntimeErrorStatus(
            "workspace_prepare_failed",
            "remote branch not found",
            """
            {"workspaceErrorCode":"git_ref_not_found","nextActions":["verify gitRef exists on the target repository"]}
            """);

        status.Retryable.ShouldBeFalse();
        status.RecoveryKind.ShouldBe("workspace_config");
        status.NextActions.ShouldContain("verify gitRef exists on the target repository");
    }

    [Fact]
    public void BuildRuntimeErrorStatus_ShouldKeepSdkResultErrorsRetryable()
    {
        var status = InfraAgentSessionService.BuildRuntimeErrorStatus(
            "claude_agent_sdk_result_error",
            "error_during_execution",
            """{"sdkResult":{"subtype":"error_during_execution"}}""");

        status.Retryable.ShouldBeTrue();
        status.RecoveryKind.ShouldBe("sdk_result_error");
        status.NextActions.ShouldContain("查看 usage/done content.sdkResult 中的官方 SDK subtype/session 信息");
    }

    [Theory]
    [InlineData("""{"sdkResult":{"subtype":"error_max_turns"}}""", "project_turn_limit")]
    [InlineData("""{"sdkResult":{"subtype":"error_during_execution"}}""", "project_execution_failed")]
    [InlineData("""{"sdkResult":null}""", "project_execution_failed")]
    [InlineData("[]", "project_execution_failed")]
    public void ProjectDraft_ShouldExplainTurnLimitOnlyWithStructuredEvidence(string content, string expected)
    {
        var status = InfraAgentSessionService.BuildRuntimeErrorStatus(
            "claude_agent_sdk_result_error", "private error_max_turns", content, isProjectDraft: true);

        status.SessionError.ShouldBe(expected);
        status.Retryable.ShouldBe(expected != "project_turn_limit");
    }

    [Fact]
    public void BuildRuntimeErrorStatus_ShouldClassifyMaxTurnsAsTerminalSdkTurnLimit()
    {
        var status = InfraAgentSessionService.BuildRuntimeErrorStatus(
            "claude_agent_sdk_result_error",
            "error_max_turns",
            """{"sdkResult":{"subtype":"error_max_turns"}}""");

        status.Retryable.ShouldBeFalse();
        status.RecoveryKind.ShouldBe("sdk_turn_limit");
        status.SessionError.ShouldBe("Claude SDK sidecar 执行失败(claude_agent_sdk_result_error)：error_max_turns");
        status.NextActions.ShouldContain("缩短单次任务提示或提高 CDS-managed official SDK runtime 的 maxTurns 后重试");
    }

    private sealed class CapturingSidecarRouter : IClaudeSidecarRouter
    {
        private readonly SidecarEvent? _event;

        public CapturingSidecarRouter(SidecarEvent? ev = null)
        {
            _event = ev;
        }

        public SidecarRunRequest? LastRequest { get; private set; }
        public bool IsConfigured => true;
        public int InstanceCount => 1;
        public int HealthyCount => 1;
        public IReadOnlyList<string> Blockers => Array.Empty<string>();
        public IReadOnlyList<string> NextActions => Array.Empty<string>();

        public async IAsyncEnumerable<SidecarEvent> RunStreamAsync(
            SidecarRunRequest request,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            LastRequest = request;
            await Task.Yield();
            yield return _event ?? new SidecarEvent { Type = SidecarEventType.Done, FinalText = "ok" };
        }

        public Task<SidecarCancelResult> CancelRunAsync(string runId, CancellationToken ct) =>
            Task.FromResult(new SidecarCancelResult(true, "ok"));

        public Task<SidecarPoolDiagnostics> GetDiagnosticsAsync(CancellationToken ct) =>
            Task.FromResult(new SidecarPoolDiagnostics(
                IsConfigured: true,
                InstanceCount: 1,
                HealthyCount: 1,
                Instances: Array.Empty<SidecarInstanceDiagnostics>(),
                RegistryLastRefreshedAt: null,
                RegistryLastRefreshError: null,
                Blockers: Array.Empty<string>(),
                NextActions: Array.Empty<string>(),
                DesiredRuntimeAdapter: "claude-agent-sdk",
                RuntimeTransport: "sidecar-runtime-adapter",
                DiscoveryMetrics: null));
    }
}
