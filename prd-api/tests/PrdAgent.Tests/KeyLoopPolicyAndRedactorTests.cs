using System.Text;
using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Security;
using Xunit;

namespace PrdAgent.Tests;

public sealed class KeyLoopPolicyAndRedactorTests
{
    [Fact]
    public void Redactor_RedactsUrlQuerySecretsAndKeepsSafeParameters()
    {
        const string candidateKey = "AIzaSyD9TestCandidateSecretKey123456789";
        var rawUrl = $"https://generativelanguage.googleapis.com/v1beta/models?key={candidateKey}&pageSize=100&customParam={candidateKey}&alt=sse";

        var redacted = UpstreamEvidenceRedactor.RedactUrl(rawUrl, candidateKey);

        Assert.DoesNotContain(candidateKey, redacted, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("key=[REDACTED]", redacted, StringComparison.Ordinal);
        Assert.Contains("customParam=[REDACTED]", redacted, StringComparison.Ordinal);
        Assert.Contains("pageSize=100", redacted, StringComparison.Ordinal);
        Assert.Contains("alt=sse", redacted, StringComparison.Ordinal);
    }

    [Fact]
    public void Redactor_FiltersHeadersByAllowlistAndScrubsLeakedSecrets()
    {
        const string secret = "sk-proj-SuperSecretKeyValue9876543210";
        var responseHeaders = new Dictionary<string, IEnumerable<string>>
        {
            ["x-request-id"] = ["req_abc123"],
            ["Set-Cookie"] = [$"session={secret}; HttpOnly"],
            ["Authorization"] = [$"Bearer {secret}"],
            ["x-custom-token"] = [secret],
            ["retry-after"] = ["15"],
            ["server"] = [$"gw-edge ({secret})"],
        };
        var contentHeaders = new Dictionary<string, IEnumerable<string>>
        {
            ["Content-Type"] = ["application/json; charset=utf-8"],
        };

        var safeHeaders = UpstreamEvidenceRedactor.RedactHeaders(responseHeaders, contentHeaders, secret);

        Assert.Equal("req_abc123", safeHeaders["x-request-id"]);
        Assert.Equal("15", safeHeaders["retry-after"]);
        Assert.Equal("application/json; charset=utf-8", safeHeaders["content-type"]);
        Assert.False(safeHeaders.ContainsKey("set-cookie"));
        Assert.False(safeHeaders.ContainsKey("authorization"));
        Assert.False(safeHeaders.ContainsKey("x-custom-token"));
        Assert.DoesNotContain(secret, safeHeaders["server"], StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Redactor_ScrubsNestedJsonSecretsAndDistinguishesFieldStates()
    {
        const string activeKey = "sk-live-0123456789abcdefSECRETKEY9988";
        var payload = $$"""
        {
          "error": {
            "message": "Incorrect API key provided: {{activeKey}}. Contact ops@example.com or Bearer sk-othersecret99999999.",
            "type": "invalid_request_error",
            "code": "   ",
            "api_key": "{{activeKey}}",
            "nested": [
              {
                "accessToken": "tok_nested_secret_value",
                "x-goog-api-key": "AIzaSyNestedGoogleKey1234567890",
                "detail": "safe-diagnostic"
              }
            ]
          },
          "choices": "not-an-array",
          "usage": null,
          "id": ""
        }
        """;

        var snap = UpstreamEvidenceRedactor.BuildResponseSnapshot(
            Encoding.UTF8.GetBytes(payload),
            "application/json",
            activeKey,
            expectedOperation: "invoke");

        Assert.True(snap.ParseSucceeded);
        Assert.NotNull(snap.BodySnapshot);
        Assert.DoesNotContain(activeKey, snap.BodySnapshot!, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("sk-othersecret99999999", snap.BodySnapshot!, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("tok_nested_secret_value", snap.BodySnapshot!, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("AIzaSyNestedGoogleKey1234567890", snap.BodySnapshot!, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("ops@example.com", snap.BodySnapshot!, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("safe-diagnostic", snap.BodySnapshot!, StringComparison.Ordinal);

        Assert.NotNull(snap.RedactedUpstreamReason);
        Assert.DoesNotContain(activeKey, snap.RedactedUpstreamReason!, StringComparison.OrdinalIgnoreCase);

        // 验证关键字段状态严格区分 missing / null / empty / whitespace / wrong-type / present
        Assert.Equal("present:string(len=21)", snap.FieldStates["error.type"]);
        Assert.Equal("whitespace", snap.FieldStates["error.code"]);
        Assert.Equal("wrong-type:string(len=12)", snap.FieldStates["choices"]);
        Assert.Equal("null", snap.FieldStates["usage"]);
        Assert.Equal("empty", snap.FieldStates["id"]);
        Assert.Equal("missing", snap.FieldStates["candidates"]);
    }

    [Fact]
    public void Redactor_HandlesNonJsonHtmlGatewayResponseSafely()
    {
        const string activeKey = "sk-html-leaked-secret-1234567890";
        var html = $"<html><body><h1>502 Bad Gateway</h1><p>Key={activeKey}</p></body></html>";

        var snap = UpstreamEvidenceRedactor.BuildResponseSnapshot(
            Encoding.UTF8.GetBytes(html),
            "text/html",
            activeKey,
            expectedOperation: "models");

        Assert.False(snap.ParseSucceeded);
        Assert.Equal("non-json-text", snap.FieldStates["$root"]);
        Assert.Equal("missing", snap.FieldStates["data"]);
        Assert.DoesNotContain(activeKey, snap.BodySnapshot ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData(null, null, null, null, "timeout", false, "TIMEOUT")]
    [InlineData(null, null, null, null, "connection", false, "NETWORK")]
    [InlineData(200, null, null, null, "bad-shape", false, "BAD_PAYLOAD_SHAPE")]
    [InlineData(407, null, null, "Proxy Authentication Required", null, false, "PROXY_AUTH_REQUIRED")]
    [InlineData(401, "invalid_api_key", "authentication_error", "Incorrect API key", null, false, "UNAUTHORIZED")]
    [InlineData(402, null, null, "Payment Required", null, false, "QUOTA_EXHAUSTED")]
    [InlineData(429, "insufficient_quota", "insufficient_quota", "You exceeded your current quota", null, true, "QUOTA_EXHAUSTED")]
    [InlineData(429, "rate_limit_exceeded", "requests", "Too many requests", null, true, "RATE_LIMITED")]
    [InlineData(403, "permission_denied", null, "Forbidden", null, false, "FORBIDDEN")]
    [InlineData(404, null, null, "Not Found", null, false, "NOT_FOUND")]
    [InlineData(404, "model_not_found", null, "The model does not exist", null, true, "MODEL_NOT_FOUND")]
    [InlineData(503, null, null, "Service Unavailable", null, true, "UPSTREAM_ERROR")]
    [InlineData(502, "insufficient_quota", "insufficient_quota", "You exceeded your current quota in SSE", "stream-error", true, "QUOTA_EXHAUSTED")]
    [InlineData(502, "invalid_api_key", "authentication_error", "Invalid API key in SSE", "stream-error", true, "UNAUTHORIZED")]
    [InlineData(502, null, null, "SSE 连接未收到终止帧即提前断开", "stream-error", true, "UPSTREAM_ERROR")]
    public void ClassifyUpstreamFailure_MapsEachFailureScenarioAccurately(
        int? status,
        string? code,
        string? type,
        string? message,
        string? stage,
        bool forModelInvoke,
        string expectedKind)
    {
        var classified = KeyLoopPolicy.ClassifyUpstreamFailure(status, code, type, message, stage, forModelInvoke);

        Assert.Equal(expectedKind, classified.FailureKind);
        Assert.False(string.IsNullOrWhiteSpace(classified.ShortText));
        Assert.False(string.IsNullOrWhiteSpace(classified.Reason));
        Assert.False(string.IsNullOrWhiteSpace(classified.Next));
    }

    [Fact]
    public void BuildRotationPlan_SelectsTop10By7dCallsAndComputesCoveragePct()
    {
        // 构造 12 个启用型号：前 10 个各 90 次调用（共 900），后 2 个各 50 次调用（共 100），总计 1000 次
        var candidates = new List<AffectedModelCandidate>();
        for (var i = 1; i <= 10; i++)
        {
            candidates.Add(new AffectedModelCandidate(
                ModelId: $"m-{i:D2}",
                ModelName: $"gpt-model-{i:D2}",
                DisplayName: $"Model {i}",
                Priority: i,
                Calls7d: 100 - i, // 99..90，均值 94.5，合计 945
                InputPricePerMillion: 1.0m,
                OutputPricePerMillion: 2.0m,
                PricePerCall: null,
                PriceCurrency: "USD"));
        }
        candidates.Add(new AffectedModelCandidate("m-11", "gpt-model-11", "Model 11", 11, 30, 1.0m, 2.0m, null, "USD"));
        candidates.Add(new AffectedModelCandidate("m-12", "gpt-model-12", "Model 12", 12, 25, 1.0m, 2.0m, null, "USD"));

        // 打乱输入顺序，验证排序确定性
        candidates.Reverse();

        var plan = KeyLoopPolicy.BuildRotationPlan(candidates);

        Assert.Equal(10, plan.Top.Count);
        Assert.Equal(12, plan.All.Count);
        Assert.Equal("gpt-model-01", plan.Top.ModelNames[0]);
        Assert.Equal("gpt-model-10", plan.Top.ModelNames[9]);
        Assert.DoesNotContain("gpt-model-11", plan.Top.ModelNames);
        Assert.DoesNotContain("gpt-model-12", plan.Top.ModelNames);

        // 945 / (945 + 30 + 25) = 94.5%
        Assert.Equal(94.5, plan.Top.CoveragePct);
        Assert.Equal(100.0, plan.All.CoveragePct);
        Assert.NotNull(plan.Top.EstCostUsd);
        Assert.NotNull(plan.All.EstCostUsd);
        Assert.True(plan.All.EstCostUsd >= plan.Top.EstCostUsd);
        Assert.Equal("近 7 天调用量前 10 的型号，占调用的 94%",
            KeyLoopPolicy.FormatCoverageSummary("top", plan.Top.Count, plan.Top.CoveragePct));
    }

    [Fact]
    public void BuildRotationPlan_ReturnsNullCoverageWhenZeroCallsInLast7Days()
    {
        var candidates = new List<AffectedModelCandidate>
        {
            new("m-b", "claude-sonnet", null, Priority: 2, Calls7d: 0, 3m, 15m, null, "USD"),
            new("m-a", "claude-haiku", null, Priority: 1, Calls7d: 0, 0.8m, 4m, null, "USD"),
        };

        var plan = KeyLoopPolicy.BuildRotationPlan(candidates);

        Assert.Equal(2, plan.Top.Count);
        Assert.Null(plan.Top.CoveragePct);
        Assert.Null(plan.All.CoveragePct);
        // 0 调用量时按 Priority 升序破平
        Assert.Equal("claude-haiku", plan.Top.ModelNames[0]);
        Assert.Equal("前 2 个启用型号（近 7 天暂无调用记录）",
            KeyLoopPolicy.FormatCoverageSummary("top", plan.Top.Count, plan.Top.CoveragePct));
    }

    [Fact]
    public void CostEstimation_NeverFakesZeroCostWhenPricingMissingOrNonUsd()
    {
        // USD 输入输出单价齐全：24 in * $2.5/1M + 16 out * $10/1M = 0.00006 + 0.00016 = 0.000220
        var tokenCost = KeyLoopPolicy.EstimateSingleCallCostUsd(2.5m, 10m, null, "USD", 24, 16);
        Assert.Equal(0.00022m, tokenCost);

        // 按次计费 USD
        var perCallCost = KeyLoopPolicy.EstimateSingleCallCostUsd(null, null, 0.04m, "usd", 24, 16);
        Assert.Equal(0.04m, perCallCost);

        // 缺输出单价 -> null
        Assert.Null(KeyLoopPolicy.EstimateSingleCallCostUsd(2.5m, null, null, "USD", 24, 16));

        // 非 USD 币种 -> null（不冒充 0 美元）
        Assert.Null(KeyLoopPolicy.EstimateSingleCallCostUsd(2.5m, 10m, null, "CNY", 24, 16));
        Assert.Null(KeyLoopPolicy.EstimateMonthlyProbeCostUsd(2.5m, 10m, null, "CNY", 30));

        // 5 档预设齐全 + 30 分钟月度探测费用（每月 1440 次）
        var presets = KeyLoopPolicy.BuildPresetEstimates(2.5m, 10m, null, "USD");
        Assert.Equal(new[] { "custom", "minimal", "stream", "tools", "vision" }, presets.Keys.OrderBy(x => x).ToArray());
        Assert.All(presets.Values, p => Assert.NotNull(p.CostUsd));

        var monthly = KeyLoopPolicy.EstimateMonthlyProbeCostUsd(2.5m, 10m, null, "USD", 30);
        // 单次 16*2.5/1M + 8*10/1M = 0.00012 USD * 1440 = 0.1728 USD
        Assert.Equal(0.1728m, monthly);
    }

    [Fact]
    public void FingerprintVisibility_NeverLeaksPlaintextOrExposesToReadOnlyRole()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["ApiKeyCrypto:Secret"] = "unit-test-crypto-secret-key-32bytes!",
            })
            .Build();

        foreach (var rawKey in new[] { "abcd", "shortkey", "sk-proj-1234567890abcdefghijklmnop" })
        {
            var fp = KeyLoopPolicy.ComputeSafeFingerprint(rawKey);
            Assert.NotNull(fp);
            Assert.NotEqual(rawKey, fp);
            Assert.True(fp!.Contains('…') || fp.Contains('·'), $"指纹应当经过掩码打码，实际返回：{fp}");

            var encrypted = GwApiKeyCrypto.Encrypt(rawKey, config);
            var (statusHidden, fpHidden) = KeyLoopPolicy.InspectEncryptedKey(encrypted, config, revealFingerprint: false);
            Assert.Equal("ok", statusHidden);
            Assert.Null(fpHidden);

            var (statusShown, fpShown) = KeyLoopPolicy.InspectEncryptedKey(encrypted, config, revealFingerprint: true);
            Assert.Equal("ok", statusShown);
            Assert.Equal(fp, fpShown);
        }

        var auditDoc = new BsonDocument
        {
            { "Action", "model.rotate_api_key" },
            { "Success", true },
            { "Changes", new BsonDocument
                {
                    { "keyFingerprint", new BsonDocument { { "from", "sk-old…1111" }, { "to", "sk-new…2222" } } },
                }
            },
        };

        var summaryReadOnly = KeyLoopPolicy.SummarizeModelAudit(auditDoc, revealFingerprint: false);
        Assert.DoesNotContain("sk-old", summaryReadOnly, StringComparison.Ordinal);
        Assert.DoesNotContain("sk-new", summaryReadOnly, StringComparison.Ordinal);

        var summaryWriter = KeyLoopPolicy.SummarizeModelAudit(auditDoc, revealFingerprint: true);
        Assert.Contains("sk-old…1111", summaryWriter, StringComparison.Ordinal);
        Assert.Contains("sk-new…2222", summaryWriter, StringComparison.Ordinal);
    }

    [Fact]
    public void ValidateModelPreset_RejectsVisionWhenModelHasNoVisionCapability()
    {
        var textOnlyModel = new BsonDocument
        {
            { "ModelName", "deepseek-chat" },
            { "IsVision", false },
            { "Capabilities", new BsonArray
                {
                    new BsonDocument { { "Type", "chat" }, { "Value", true } },
                }
            },
        };

        var (supportedVision, codeVision, msgVision) = KeyLoopPolicy.ValidateModelPreset(textOnlyModel, "vision");
        Assert.False(supportedVision);
        Assert.Equal("VISION_UNSUPPORTED", codeVision);
        Assert.False(string.IsNullOrWhiteSpace(msgVision));

        var (supportedMinimal, codeMinimal, _) = KeyLoopPolicy.ValidateModelPreset(textOnlyModel, "minimal");
        Assert.True(supportedMinimal);
        Assert.Null(codeMinimal);

        var visionModel = new BsonDocument
        {
            { "ModelName", "custom-multimodal-v1" },
            { "IsVision", true },
        };
        var (supportedOnVisionModel, _, _) = KeyLoopPolicy.ValidateModelPreset(visionModel, "vision");
        Assert.True(supportedOnVisionModel);
    }

    [Fact]
    public void ClassifyUpstreamFailure_DoesNotOverride5xxOutageWithAuthOrQuotaKeywords()
    {
        var outageWithAuthWord = KeyLoopPolicy.ClassifyUpstreamFailure(
            httpStatus: 502,
            upstreamErrorCode: null,
            upstreamErrorType: "bad_gateway",
            upstreamMessage: "upstream internal worker unauthorized handshake",
            failureStage: null,
            forModelInvoke: true);
        Assert.Equal("UPSTREAM_ERROR", outageWithAuthWord.FailureKind);

        var outageWithQuotaWord = KeyLoopPolicy.ClassifyUpstreamFailure(
            httpStatus: 503,
            upstreamErrorCode: null,
            upstreamErrorType: "service_unavailable",
            upstreamMessage: "billing microservice quota cache unavailable",
            failureStage: null,
            forModelInvoke: false);
        Assert.Equal("UPSTREAM_ERROR", outageWithQuotaWord.FailureKind);

        var real401 = KeyLoopPolicy.ClassifyUpstreamFailure(
            httpStatus: 401,
            upstreamErrorCode: "invalid_api_key",
            upstreamErrorType: "authentication_error",
            upstreamMessage: "Incorrect API key provided",
            failureStage: null,
            forModelInvoke: false);
        Assert.Equal("UNAUTHORIZED", real401.FailureKind);
    }

    [Fact]
    public void AggregateRotationTotalCostUsd_ReturnsNullWhenSucceededItemLacksPricing()
    {
        var allPricedWithFailed = new (string State, decimal? CostUsd)[]
        {
            ("ok", 0.00012m),
            ("err", null),
            ("ok", 0.00008m),
        };
        Assert.Equal(0.0002m, KeyLoopPolicy.AggregateRotationTotalCostUsd(allPricedWithFailed));

        var mixedUnpricedSucceeded = new (string State, decimal? CostUsd)[]
        {
            ("ok", 0.00012m),
            ("ok", null),
        };
        Assert.Null(KeyLoopPolicy.AggregateRotationTotalCostUsd(mixedUnpricedSucceeded));
    }

    [Fact]
    public void ResolveExchangeInvokeUrl_PreservesFullEndpointAndReplacesModelPlaceholder()
    {
        var fullOpenAi = KeyLoopPolicy.ResolveExchangeInvokeUrl(
            "https://provider.example/v1/chat/completions",
            "gpt-5.6-sol");
        Assert.Equal("https://provider.example/v1/chat/completions", fullOpenAi);

        var withPlaceholderAndWss = KeyLoopPolicy.ResolveExchangeInvokeUrl(
            "wss://relay.example/models/{model}:streamGenerateContent",
            "gemini-2.5-pro");
        Assert.Equal("https://relay.example/models/gemini-2.5-pro:streamGenerateContent", withPlaceholderAndWss);
    }

    [Fact]
    public void AdaptOpenAiStreamingRetryParameters_IsolatesStreamOptionsFromTokenParamFlip()
    {
        // 仅拒绝 stream_options 时：只关闭 stream_options，保留 max_tokens（useCompletionTokens=false）不变
        var step1 = KeyLoopPolicy.AdaptOpenAiStreamingRetryParameters(
            includeStreamOptions: true,
            useCompletionTokens: false,
            canFlipTokenParam: true,
            upstreamReason: "Unknown parameter: 'stream_options'.");
        Assert.True(step1.ShouldRetry);
        Assert.False(step1.NextIncludeStreamOptions);
        Assert.False(step1.NextUseCompletionTokens);
        Assert.False(step1.DidFlipTokenParam);

        // 随后若上游再拒绝 max_tokens：单独切换为 max_completion_tokens
        var step2 = KeyLoopPolicy.AdaptOpenAiStreamingRetryParameters(
            includeStreamOptions: step1.NextIncludeStreamOptions,
            useCompletionTokens: step1.NextUseCompletionTokens,
            canFlipTokenParam: true,
            upstreamReason: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
        Assert.True(step2.ShouldRetry);
        Assert.False(step2.NextIncludeStreamOptions);
        Assert.True(step2.NextUseCompletionTokens);
        Assert.True(step2.DidFlipTokenParam);

        // 已翻转过一次 token 参数后不再来回翻转
        var step3 = KeyLoopPolicy.AdaptOpenAiStreamingRetryParameters(
            includeStreamOptions: step2.NextIncludeStreamOptions,
            useCompletionTokens: step2.NextUseCompletionTokens,
            canFlipTokenParam: false,
            upstreamReason: "Invalid max_completion_tokens value");
        Assert.False(step3.ShouldRetry);
    }

    [Fact]
    public void TryValidateSingleModelMetadataJson_RejectsHtmlAndMismatchedModelIds()
    {
        var htmlBytes = System.Text.Encoding.UTF8.GetBytes("<html><body>Welcome Portal</body></html>");
        Assert.False(KeyLoopPolicy.TryValidateSingleModelMetadataJson(htmlBytes, "gpt-image-2", out var htmlBizErr, out var htmlMismatch));
        Assert.False(htmlBizErr);
        Assert.False(htmlMismatch);

        var wrongModelBytes = System.Text.Encoding.UTF8.GetBytes("{\"id\":\"gpt-4o-mini\",\"object\":\"model\"}");
        Assert.False(KeyLoopPolicy.TryValidateSingleModelMetadataJson(wrongModelBytes, "gpt-image-2", out var wrongBizErr, out var wrongMismatch));
        Assert.False(wrongBizErr);
        Assert.True(wrongMismatch);

        var bizErrBytes = System.Text.Encoding.UTF8.GetBytes("{\"error\":{\"message\":\"Invalid key\"}}");
        Assert.False(KeyLoopPolicy.TryValidateSingleModelMetadataJson(bizErrBytes, "gpt-image-2", out var errBiz, out _));
        Assert.True(errBiz);

        var validBytes = System.Text.Encoding.UTF8.GetBytes("{\"id\":\"openai/gpt-image-2\",\"object\":\"model\"}");
        Assert.True(KeyLoopPolicy.TryValidateSingleModelMetadataJson(validBytes, "gpt-image-2", out var okBiz, out var okMismatch));
        Assert.False(okBiz);
        Assert.False(okMismatch);
    }

    [Fact]
    public void IsOpenAiZeroTokenAuthValidationPassed_AcceptsStructuredParamValidationAndRejectsAuthErrors()
    {
        Assert.True(KeyLoopPolicy.IsOpenAiZeroTokenAuthValidationPassed(
            httpStatus: 400,
            jsonParseSucceeded: true,
            upstreamErrorCode: "missing_required_parameter",
            upstreamErrorType: "invalid_request_error",
            upstreamMessage: "you must provide a model parameter"));

        Assert.False(KeyLoopPolicy.IsOpenAiZeroTokenAuthValidationPassed(
            httpStatus: 400,
            jsonParseSucceeded: false,
            upstreamErrorCode: null,
            upstreamErrorType: null,
            upstreamMessage: "<html>400 Bad Request</html>"));

        Assert.False(KeyLoopPolicy.IsOpenAiZeroTokenAuthValidationPassed(
            httpStatus: 400,
            jsonParseSucceeded: true,
            upstreamErrorCode: "invalid_api_key",
            upstreamErrorType: "authentication_error",
            upstreamMessage: "Incorrect API key provided"));
    }

    [Fact]
    public void ShouldFlipOpenAiTokenParameterName_DoesNotFlipOnValueRangeErrors()
    {
        // max_tokens / max_completion_tokens 数值范围报错（而非参数名不支持）：绝不能翻转参数名
        Assert.False(KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(
            currentlyUsingCompletionTokens: false,
            upstreamReason: "Invalid 'max_tokens': integer below minimum value. Expected a value >= 16."));
        Assert.False(KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(
            currentlyUsingCompletionTokens: true,
            upstreamReason: "Invalid 'max_completion_tokens': integer below minimum value. Expected a value >= 16."));
        Assert.False(KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(
            currentlyUsingCompletionTokens: true,
            upstreamReason: "custom_max_tokens_limit exceeded for request."));

        // 明确指出当前参数名 unsupported 或提示使用对侧参数名：允许翻转
        Assert.True(KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(
            currentlyUsingCompletionTokens: false,
            upstreamReason: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."));
        Assert.True(KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(
            currentlyUsingCompletionTokens: true,
            upstreamReason: "Unknown parameter: 'max_completion_tokens'."));
    }

    [Fact]
    public async Task ReadBoundedSseLinesAsync_StopsImmediatelyWhenSingleLineOrTotalBytesExceedCap()
    {
        // 单行无换行超限
        var hugeLine = new byte[1024];
        Array.Fill(hugeLine, (byte)'a');
        using var lineStream = new MemoryStream(hugeLine);
        var lineItems = new List<(string? Line, bool LimitExceeded)>();
        await foreach (var item in KeyLoopPolicy.ReadBoundedSseLinesAsync(lineStream, maxLineBytes: 256, maxTotalBytes: 4096, CancellationToken.None))
        {
            lineItems.Add(item);
        }
        Assert.Contains(lineItems, x => x.LimitExceeded);

        // 多行累计字节超限
        var multiLines = System.Text.Encoding.UTF8.GetBytes(string.Join("\n", Enumerable.Repeat("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}", 30)) + "\n");
        using var totalStream = new MemoryStream(multiLines);
        var totalItems = new List<(string? Line, bool LimitExceeded)>();
        await foreach (var item in KeyLoopPolicy.ReadBoundedSseLinesAsync(totalStream, maxLineBytes: 256, maxTotalBytes: 512, CancellationToken.None))
        {
            totalItems.Add(item);
        }
        Assert.Contains(totalItems, x => x.LimitExceeded);
    }

    [Fact]
    public void IsClaudeZeroTokenAuthValidationPassed_RejectsPortalOrError2xxAndAcceptsValidMessageOrParamError()
    {
        var html200 = System.Text.Encoding.UTF8.GetBytes("<html><body>Portal</body></html>");
        Assert.False(KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(200, html200, null, null, null));

        var err200 = System.Text.Encoding.UTF8.GetBytes("{\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"bad key\"}}");
        Assert.False(KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(200, err200, null, "authentication_error", "bad key"));

        var generic200 = System.Text.Encoding.UTF8.GetBytes("{\"ok\":true}");
        Assert.False(KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(200, generic200, null, null, null));

        var msg200 = System.Text.Encoding.UTF8.GetBytes("{\"id\":\"msg_1\",\"type\":\"message\",\"content\":[]}");
        Assert.True(KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(200, msg200, null, null, null));

        var param400 = System.Text.Encoding.UTF8.GetBytes("{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"model: Field required\"}}");
        Assert.True(KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(400, param400, null, "invalid_request_error", "model: Field required"));
    }

    [Fact]
    public void BuildSseResponseSnapshot_PreservesRedactedRawFramesAndExtractsInStreamErrorAndSummary()
    {
        const string secret = "sk-ant-secret-key-999999";
        var lines = new[]
        {
            "event: message_start",
            "data: {\"type\":\"message_start\",\"apiKey\":\"" + secret + "\"}",
            "data: not-valid-json-frame",
            "data: {\"type\":\"error\",\"error\":{\"code\":\"overloaded\",\"type\":\"overloaded_error\",\"message\":\"Upstream overloaded for " + secret + "\"}}",
        };
        var rawBytes = lines.Sum(l => System.Text.Encoding.UTF8.GetByteCount(l) + 1);
        var snap = UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
            rawLines: lines,
            originalBytes: rawBytes,
            hitReadLimit: false,
            parsedJsonFrames: 2,
            invalidJsonFrames: 1,
            sawTermination: false,
            finishReason: null,
            outputChars: 0,
            inputTokens: 12,
            outputTokens: 0,
            upstreamErrorCode: "overloaded",
            upstreamErrorType: "overloaded_error",
            streamErrorMessage: "Upstream overloaded for " + secret,
            activeSecret: secret);

        Assert.False(snap.ParseSucceeded);
        Assert.Equal(rawBytes, snap.OriginalBytes);
        Assert.Equal("overloaded", snap.UpstreamErrorCode);
        Assert.Equal("overloaded_error", snap.UpstreamErrorType);
        Assert.DoesNotContain(secret, snap.BodySnapshot ?? string.Empty);
        Assert.DoesNotContain(secret, snap.RedactedUpstreamReason ?? string.Empty);
        Assert.Contains("data: not-valid-json-frame", snap.BodySnapshot ?? string.Empty);
        Assert.Contains("overloaded_error", snap.BodySnapshot ?? string.Empty);
        Assert.Equal("false", snap.FieldStates["streamCompleted"]);
        Assert.Equal("1", snap.FieldStates["invalidFrames"]);
        Assert.False(snap.Truncated);
        Assert.Null(snap.TruncateReason);

        // 完整短流（含空分隔行计入 originalBytes 及密钥脱敏变短）不得误标为截断
        var completeShortLines = new[]
        {
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}",
            "data: [DONE]",
        };
        var completeSnap = UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
            rawLines: completeShortLines,
            originalBytes: completeShortLines.Sum(l => System.Text.Encoding.UTF8.GetByteCount(l) + 2) + 64,
            hitReadLimit: false,
            parsedJsonFrames: 1,
            invalidJsonFrames: 0,
            sawTermination: true,
            finishReason: "stop",
            outputChars: 2,
            inputTokens: 5,
            outputTokens: 1,
            upstreamErrorCode: null,
            upstreamErrorType: null,
            streamErrorMessage: null,
            activeSecret: secret);
        Assert.True(completeSnap.ParseSucceeded);
        Assert.False(completeSnap.Truncated);
        Assert.Null(completeSnap.TruncateReason);

        // 调用方因首尾窗口丢弃了中间帧（即便保留帧总字节未超 16KB）也必须插入省略标记并标为截断
        var middleOmittedSnap = UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
            rawLines: new[] { "data: {\"choices\":[{\"delta\":{\"content\":\"head\"}}]}" },
            originalBytes: 4096,
            hitReadLimit: false,
            parsedJsonFrames: 42,
            invalidJsonFrames: 0,
            sawTermination: true,
            finishReason: "stop",
            outputChars: 120,
            inputTokens: 10,
            outputTokens: 40,
            upstreamErrorCode: null,
            upstreamErrorType: null,
            streamErrorMessage: null,
            activeSecret: secret,
            tailRawLines: new[] { "data: [DONE]" },
            omittedMiddleLines: 40);
        Assert.True(middleOmittedSnap.Truncated);
        Assert.Equal("exceeded-snapshot-byte-limit", middleOmittedSnap.TruncateReason);
        Assert.Contains("...(omitted 40 SSE lines)...", middleOmittedSnap.BodySnapshot ?? string.Empty);
    }

    [Fact]
    public void FormatCoverageSummary_And_EvaluateInitialEvidenceFailure_ReflectActualOutcome()
    {
        // all 范围被 50 项封顶时不得声称覆盖全部启用型号
        Assert.Equal(
            "按调用量优先的前 50 / 68 个启用型号，占调用的 94%",
            KeyLoopPolicy.FormatCoverageSummary("all", selectedCount: 50, coveragePct: 94.2, totalCandidateCount: 68));
        Assert.Equal(
            "全部 12 个启用型号",
            KeyLoopPolicy.FormatCoverageSummary("all", selectedCount: 12, coveragePct: 100.0, totalCandidateCount: 12));

        // HTTP 200 但正文包含业务 error 时，初始证据必须归类为失败而非上游调用成功
        var err200Bytes = System.Text.Encoding.UTF8.GetBytes("{\"error\":{\"code\":\"invalid_api_key\",\"message\":\"Invalid API key\"}}");
        var err200Snap = UpstreamEvidenceRedactor.BuildResponseSnapshot(err200Bytes, "application/json", "sk-test-123456", expectedOperation: "openai.chat.invoke");
        var errCls = KeyLoopPolicy.EvaluateInitialEvidenceFailure(200, null, "openai.chat.invoke", err200Snap);
        Assert.NotNull(errCls);
        Assert.Equal("UNAUTHORIZED", errCls!.FailureKind);

        // HTTP 200 HTML 门户页必须归类为 BAD_PAYLOAD_SHAPE
        var html200Bytes = System.Text.Encoding.UTF8.GetBytes("<html><body>Login</body></html>");
        var html200Snap = UpstreamEvidenceRedactor.BuildResponseSnapshot(html200Bytes, "text/html", null, expectedOperation: "openai.chat.invoke");
        var htmlCls = KeyLoopPolicy.EvaluateInitialEvidenceFailure(200, null, "openai.chat.invoke", html200Snap);
        Assert.NotNull(htmlCls);
        Assert.Equal("BAD_PAYLOAD_SHAPE", htmlCls!.FailureKind);
    }
}
