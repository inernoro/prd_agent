using PrdAgent.Api.Services;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Xunit;

namespace PrdAgent.Api.Tests;

/// <summary>
/// 守的是「远端失败时用户拿到的那句话」的几条性质：原因要换成人话交出去（原文进日志）、
/// 追不到要明说、不许再把人指向一条已经销毁的会话。红绿闭环：把 Describe 改回固定文案，
/// 或改回把远端原文拼进文案，这里会红。
/// </summary>
public sealed class OpenDesignFailureMessageTests
{
    [Theory]
    [InlineData("agent_workspace_runtime_failed", "任务执行繁忙，请稍后重试。", true)]
    [InlineData("agent_workspace_runtime_failed", "任务执行繁忙，请稍后重试。 private", false)]
    [InlineData("agent_workspace_runtime_failed", "任务执行超时，请核对实际结果后再继续。", false)]
    [InlineData("open_design_run_failed", "任务执行繁忙，请稍后重试。", false)]
    public void IdentifiesWorkspaceBusyOnlyForTheFixedRunnerDiagnostic(string code, string message, bool busy)
    {
        var payload = System.Text.Json.JsonSerializer.Serialize(new { code, message, retryable = false });
        var failure = OpenDesignEventTranslator.RemoteFailure(payload);
        var reason = Assert.IsType<OpenDesignRemoteDiagnosticException>(failure.InnerException);
        var stored = WebPageDesignArtifactLifecycleAdapter.NormalizeFailureCode(reason.ToRuntimeFailure()!.Code);
        Assert.Equal(busy, stored == "workspace_execution_busy");
        var evidence = PrdAgent.Api.Controllers.Api.DesignArtifactsController.RuntimeEventFailureCode(payload);
        Assert.Equal(busy, evidence == "workspace_execution_busy");
        Assert.Equal(busy, failure.Message.Contains("工作区繁忙"));
        Assert.DoesNotContain("private", failure.Message);
        Assert.Equal(message, reason.Diagnostic);
    }

    [Theory]
    [InlineData("{}", null)]
    [InlineData("[]", null)]
    [InlineData("{", null)]
    [InlineData("{\"code\":\"agent_workspace_runtime_failed\",\"message\":{}}", null)]
    [InlineData("{\"code\":\"workspace_execution_busy\"}", null)]
    [InlineData("{\"code\":\"cds_session_lost\"}", "cds_session_lost")]
    [InlineData("{\"code\":\"open_design_run_failed\",\"message\":\"unexpected status 502 Bad Gateway: private\"}", "design_gateway_response_failed")]
    [InlineData("{\"code\":\"open_design_run_failed\",\"message\":\"unexpected status 402 Payment Required\"}", "design_gateway_response_failed")]
    [InlineData("{\"code\":\"open_design_run_failed\",\"message\":\"502 credit_balance_exhausted\"}", "open_design_run_failed")]
    [InlineData("{\"code\":\"open_design_run_failed\",\"message\":\"逻辑模型没有可用上游 Offering\"}", "design_model_route_unavailable")]
    public void ExportsOnlyKnownRemoteCodesAndNoDiagnostics(string json, string? expected) =>
        Assert.Equal(expected, PrdAgent.Api.Controllers.Api.DesignArtifactsController.RuntimeEventFailureCode(json));

    [Fact]
    public void LostCdsSessionIdentifiesTheInterruptionWithoutLeakingDiagnosticText()
    {
        var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, "internal session id", "cds_session_lost");
        Assert.Contains("执行会话已中断", error.Message);
        Assert.Contains("重新发起", error.Message);
        Assert.DoesNotContain("internal session id", error.Message);
        Assert.Contains("internal session id", error.InnerException!.Message);
    }

    [Fact]
    public void OnlyVerifiedFailedNativeCallsCanOverrideTheFinalRouteError()
    {
        const string audit = """{"_gateway_audit":"native-responses-terminal-usage","status":"failed","error":{"type":"insufficient_quota","code":"credit_balance_exhausted"}}""";
        var code = PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("failed", 502, audit);
        Assert.Equal("LLM_INSUFFICIENT_BALANCE", code);
        Assert.Contains("上游 AI 服务账户余额不足", PrdAgent.Api.Controllers.Api.DesignArtifactsController.DescribeQuickCreationFailure(code));
        Assert.Null(PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("succeeded", 200, audit));
        Assert.Null(PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("failed", 502, audit.Replace("_gateway_audit", "text")));
        Assert.Null(PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("failed", 502, "{"));
    }

    [Fact]
    public void InvalidContextOnlyMatchesTheStructuredProviderCode()
    {
        const string audit = """{"_gateway_audit":"native-responses-terminal-usage","error":{"code":"invalid_encrypted_content","message":"private"}}""";
        var code = PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("failed", 400, audit);
        Assert.Equal("design_model_context_invalid", code);
        var message = PrdAgent.Api.Controllers.Api.DesignArtifactsController.DescribeQuickCreationFailure(code);
        Assert.Contains("加密上下文", message);
        Assert.DoesNotContain("private", message);
        Assert.Null(PrdAgent.Api.Controllers.Api.DesignArtifactsController.NativeFailureCode("failed", 400, audit.Replace("code", "text")));
    }

    [Theory]
    [InlineData("design_output_quality_rejected", "index.html contains a measured claim with unresolved source context", true)]
    [InlineData("design_output_quality_rejected", "index.html contains a measured claim with unresolved source context private", false)]
    [InlineData("design_output_invalid", "index.html contains a measured claim with unresolved source context", false)]
    [InlineData("design_output_quality_rejected", "unrelated private", false)]
    public void QuantityMismatchSurvivesRuntimeMappingWithoutExposingDetails(string code, string message, bool expected)
    {
        var payload = System.Text.Json.JsonSerializer.Serialize(new
        {
            code, message,
            details = new { measuredClaimOrdinal = 11, measuredClaimToken = "private", repairAttempts = 4 },
        });
        var failure = OpenDesignEventTranslator.RemoteFailure(payload);
        var reason = Assert.IsType<OpenDesignRemoteDiagnosticException>(failure.InnerException);
        var result = reason.ToRuntimeFailure()!;
        Assert.Equal(code, result.Code);
        Assert.Equal(4, result.RepairAttempts);
        Assert.Equal(expected, result.IssueCodes.Contains("measured_claim_context_unresolved"));
        Assert.Equal(expected, failure.Message.Contains("已有补答"));
        Assert.Equal(expected, failure.Message.Contains("数量"));
        Assert.DoesNotContain("private", failure.Message);
        Assert.DoesNotContain("index.html", failure.Message);
    }

    [Fact]
    public void UnavailableRouteSurvivesLifecycleAndHidesDiagnostic()
    {
        var error = OpenDesignEventTranslator.RemoteFailure(
            """{"code":"open_design_run_failed","message":"unexpected status 404 Not Found: 逻辑模型没有可用上游 Offering: future-chat-999, url: https://private.invalid"}""");
        var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException);
        Assert.Contains("future-chat-999", diagnostic.Diagnostic);
        var code = WebPageDesignArtifactLifecycleAdapter.NormalizeFailureCode(diagnostic.ToRuntimeFailure()!.Code);
        Assert.Equal("design_model_route_unavailable", code);
        var userText = PrdAgent.Api.Controllers.Api.DesignArtifactsController.DescribeQuickCreationFailure(code);
        foreach (var text in new[] { error.Message, userText! })
        {
            Assert.Contains("上游", text);
            Assert.Contains("管理员", text);
            Assert.Contains("重试", text);
            Assert.DoesNotContain("404", text);
            Assert.DoesNotContain("future-chat-999", text);
            Assert.DoesNotContain("private.invalid", text);
        }
        Assert.DoesNotContain("上游", OpenDesignFailureMessage.Describe(OpenDesignFailureStage.RemoteRun, "404 Not Found"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void GatewayResponseFailureSurvivesDeliveryWithoutGuessingQuota(bool film)
    {
        const string payload = """{"code":"open_design_run_failed","message":"reconnecting (unexpected status 502 Bad Gateway: connection error, url: https://example.invalid)"}""";
        var error = OpenDesignEventTranslator.RemoteFailure(payload, codeFilm: film);
        var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException);
        Assert.Contains("502 Bad Gateway", diagnostic.Diagnostic);
        var code = diagnostic.ToRuntimeFailure()!.Code;
        if (!film) code = WebPageDesignArtifactLifecycleAdapter.NormalizeFailureCode(code);
        Assert.Equal("design_gateway_response_failed", code);
        var message = PrdAgent.Api.Controllers.Api.DesignArtifactsController.DescribeQuickCreationFailure(code);
        foreach (var text in new[] { error.Message, message! })
        {
            Assert.Contains("连接上游", text);
            Assert.Contains("重试", text);
            Assert.DoesNotContain("502", text);
            Assert.DoesNotContain("invalid", text);
            Assert.DoesNotContain("额度", text);
            Assert.DoesNotContain("没有可用", text);
        }
    }

    [Theory]
    [InlineData("open_design_run_failed", "page 502")]
    [InlineData("design_output_invalid", "unexpected status 502 Bad Gateway")]
    public void OtherDiagnosticsAreNotGatewayOutages(string code, string reason)
    {
        var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, reason, code);
        var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException);
        Assert.Equal(code, diagnostic.ToRuntimeFailure()!.Code);
    }

    [Fact]
    public void WebResourceRejectionReachesTheAuthorWithoutRawDiagnostics()
    {
        const string detail = "index.html contains an embedded navigation or document primitive";
        var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, detail, "design_output_not_self_contained");
        var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException);
        var code = WebPageDesignArtifactLifecycleAdapter.NormalizeFailureCode(diagnostic.ToRuntimeFailure()!.Code);
        Assert.Equal("design_output_not_self_contained", code);
        Assert.Contains("资源", error.Message);
        Assert.DoesNotContain(detail, error.Message);
        var message = PrdAgent.Api.Controllers.Api.DesignArtifactsController.DescribeQuickCreationFailure(code);
        Assert.Contains("原稿", message);
        Assert.Contains("资源引用", message);
        Assert.DoesNotContain("index.html", message);
    }

    [Fact]
    public void NewAttemptsMigrateOnlyTheRetiredDesignModel()
    {
        var original = new PrdAgent.Core.Models.DesignArtifactLlmRequestPolicy { Model = "gpt-6.2-sol", ReasoningEffort = "high" };
        var next = PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(original);
        Assert.Equal("gpt-6.3-astra", next!.Model);
        Assert.Equal("high", next.ReasoningEffort);
        Assert.Equal("gpt-6.2-sol", original.Model);
        original.Model = "future-chat-999";
        Assert.Same(original, PrdAgent.Api.Controllers.Api.DesignArtifactsController.PolicyForNewAttempt(original));
    }

    /// <summary>
    /// PR #1533 评审 4081291421：远端原文（文件名、端点名、HTTP 细节）不许直接摆到用户面前。
    /// 已登记的错误码换成稳定的人话原因；原文不丢，挂在异常链里进日志。
    /// 此前这里断言的恰恰是「原文必须出现在用户文案里」——那条断言锁死的正是被评审指出的缺陷。
    /// </summary>
    /// <summary>
    /// 视频的某一幕没过打包检查时，用户要知道「从这里继续」会重做那一幕，而不是被告知「页面没过校验」。
    /// 哪一幕、违反哪条限制只进异常链。把视频专用行删掉，这里会红。
    /// </summary>
    [Fact]
    public void 视频分幕代码没过打包检查时指向从这里继续且不露原文()
    {
        const string raw = "Scene 1 has invalid browser animation code: the source contains forbidden identifiers: requestAnimationFrame";
        var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, raw, "design_output_invalid", codeFilm: true);

        Assert.StartsWith("视频生成失败：", error.Message);
        Assert.Contains("动画代码没有通过打包检查", error.Message);
        Assert.Contains("从这里继续", error.Message);
        Assert.DoesNotContain("页面", error.Message);
        Assert.DoesNotContain("requestAnimationFrame", error.Message);
        Assert.Contains(raw, error.InnerException!.Message);

        var page = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, raw, "design_output_invalid");
        Assert.Contains("没有通过发布前的校验", page.Message);
    }

    [Fact]
    public void 已登记的远端错误码换成人话原因且原文只进异常链()
    {
        const string raw = "index.html contains an empty link target";
        var error = OpenDesignFailureMessage.Failure(
            OpenDesignFailureStage.RemoteRun,
            raw,
            "design_output_quality_rejected");

        Assert.DoesNotContain(raw, error.Message);
        Assert.Contains("没有通过发布前的校验", error.Message);
        Assert.Contains("下一步：", error.Message);
        var diagnostic = Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException);
        Assert.Equal(raw, diagnostic.Diagnostic);
        Assert.Equal("design_output_quality_rejected", diagnostic.RemoteCode);
    }

    [Theory]
    [InlineData("design_browser_quality_rejected", "最后一版预览")]
    [InlineData("browser_quality_unavailable", "隔离浏览器")]
    [InlineData("workspace_quality_evidence_unsupported", "传递任务资料或结果")]
    public void 浏览器质量失败给用户保留结果或明确恢复动作(string code, string expected)
    {
        var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.RemoteRun, "internal browser detail", code);

        Assert.Contains(expected, error.Message, StringComparison.Ordinal);
        Assert.Contains("下一步：", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("internal browser detail", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void 未登记或没有错误码的远端原文也不进用户文案()
    {
        foreach (var code in new string?[] { null, "", "some_future_code" })
        {
            const string raw = "POST /internal/workspace/commit failed: HTTP 500 at /srv/od/worker.js:88";
            var error = OpenDesignFailureMessage.Failure(OpenDesignFailureStage.StartupFailed, raw, code);

            Assert.DoesNotContain("/internal/workspace/commit", error.Message);
            Assert.DoesNotContain("worker.js", error.Message);
            Assert.Contains(OpenDesignFailureMessage.UnmappedReason, error.Message);
            // 看不到原文，就不能让用户「按上面这条原因处理」。
            Assert.DoesNotContain("按上面这条原因", error.Message);
            Assert.Contains("下一步：", error.Message);
            Assert.Equal(raw, Assert.IsType<OpenDesignRemoteDiagnosticException>(error.InnerException).Diagnostic);
        }
    }

    [Fact]
    public void 远端没给原因时必须明说追不到而不是编一个()
    {
        foreach (var blank in new string?[] { null, "", "   ", "unknown", "UNKNOWN" })
        {
            var message = OpenDesignFailureMessage.Describe(OpenDesignFailureStage.RemoteSessionEnded, blank);

            Assert.Contains("远端没有回传原因", message);
            Assert.Contains(OpenDesignFailureStage.NextStepWithoutReason, message);
        }
    }

    [Fact]
    public void 任何阶段都不许再把用户指向已经销毁的CDS会话日志()
    {
        var stages = new[]
        {
            OpenDesignFailureStage.Dispatch,
            OpenDesignFailureStage.RemoteRun,
            OpenDesignFailureStage.RemoteSessionEnded,
            OpenDesignFailureStage.StartupFailed,
            OpenDesignFailureStage.StartupDeadline,
            OpenDesignFailureStage.Deadline(TimeSpan.FromMinutes(15)),
        };

        foreach (var stage in stages)
        {
            foreach (var reason in new string?[] { null, "boom" })
            {
                var message = OpenDesignFailureMessage.Describe(stage, reason);

                Assert.DoesNotContain("会话日志", message);
                // 下一步是必填字段，任何阶段任何原因都必须渲染出来。
                Assert.Contains("下一步：", message);
            }
        }
    }

    [Fact]
    public void 超时阶段必须说出真实的超时分钟数而不是写死的十五()
    {
        var message = OpenDesignFailureMessage.Describe(
            OpenDesignFailureStage.Deadline(TimeSpan.FromMinutes(7)),
            remoteReason: null);

        Assert.Contains("7 分钟", message);
    }

    [Fact]
    public void 超长原因也不会把一整段日志摔到用户脸上()
    {
        var message = OpenDesignFailureMessage.Describe(
            OpenDesignFailureStage.RemoteRun,
            new string('x', 5000));

        Assert.True(message.Length < 800, $"实际长度 {message.Length}");
        Assert.DoesNotContain("xxxx", message);
    }

    /// <summary>
    /// Describe 不再重做一遍脱敏，靠的是两个入参在落库前就已经过滤过。这条守的是那个前提：
    /// 前提塌了（CDS 事件不再脱敏），这里会红，而不是等凭据从错误文案里漏出去才发现。
    /// </summary>
    [Fact]
    public void 远端事件里的凭据在落库前就必须被抹掉()
    {
        var sanitized = InfraAgentSessionService.SanitizeCdsEventPayload(
            """{"message":"upstream rejected: Authorization: Bearer sk-live-abcdefgh12345678"}""");

        Assert.DoesNotContain("sk-live-abcdefgh12345678", sanitized);
    }
}
