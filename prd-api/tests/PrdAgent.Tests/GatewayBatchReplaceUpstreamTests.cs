using MongoDB.Bson;
using PrdAgent.Core.LlmGateway;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGw.LogicalModels;
using Xunit;

namespace PrdAgent.Tests;

/// <summary>
/// 公开模型目录分级、强类型请求契约与一键批量替换策略单测。
/// </summary>
public class GatewayBatchReplaceUpstreamTests
{
    [Theory]
    [InlineData(null, "default-chat-curated", "pinned", true, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "default-code", "pinned", false, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "document-store-transcribe-summary", "pinned", false, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "image-quality", "stable", false, "gpt-image-2.6-flare", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "quickstart-chat", null, false, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "my-custom-alias", "pinned", false, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    [InlineData(null, "gpt-6.3-astra", "pinned", false, "gpt-6.3-astra", GatewayModelCatalogPolicy.PinnedModel)]
    [InlineData(null, "gpt-6.3-astra", "pinned", false, "openai/gpt-6.3-astra", GatewayModelCatalogPolicy.PinnedModel)]
    [InlineData(null, "doubao-seed-tts-3.0", "pinned", false, "doubao-seed-tts-3.0", GatewayModelCatalogPolicy.PinnedModel)]
    [InlineData("pinned_model", "default-chat-curated", "stable", true, "gpt-6.3-astra", GatewayModelCatalogPolicy.PinnedModel)]
    [InlineData("builtin_service", "gpt-6.3-astra", "pinned", false, "gpt-6.3-astra", GatewayModelCatalogPolicy.BuiltinService)]
    public void ClassifyTier_SeparatesBuiltinServicesAndPinnedModels(
        string? explicitTier,
        string publicId,
        string? identityKind,
        bool isDefaultForType,
        string? primaryUpstream,
        string expected)
    {
        var actual = GatewayModelCatalogPolicy.ClassifyTier(
            explicitTier, publicId, identityKind, isDefaultForType, primaryUpstream);
        Assert.Equal(expected, actual);
    }

    [Fact]
    public void BuildRequestContract_EnforcesRealServingRoutesAndForbiddenParams()
    {
        var chat = GatewayModelCatalogPolicy.BuildRequestContract("chat");
        Assert.Equal("POST /v1/chat/completions", chat.PreferredEndpoint);
        Assert.All(chat.AllowedEndpoints, ep => Assert.Contains("/chat/completions", ep, StringComparison.Ordinal));
        Assert.Contains("messages", chat.RequiredParameters);
        Assert.Contains("prompt", chat.ForbiddenParameters);
        Assert.Contains("pinned_platform_id", chat.ForbiddenParameters);
        Assert.True(chat.SupportsAutoFallback);

        var claude = GatewayModelCatalogPolicy.BuildRequestContract("chat", primaryProtocol: "anthropic");
        Assert.Equal("POST /v1/messages", claude.PreferredEndpoint);
        Assert.Single(claude.AllowedEndpoints, "POST /v1/messages");
        Assert.Contains("max_tokens", claude.RequiredParameters);
        Assert.Equal("claude-compatible", claude.Protocol);

        // code / intent / long-context 必须推荐能显式传递 ModelType 的原生入口，避免走 /v1/chat/completions 被固定为 chat
        var code = GatewayModelCatalogPolicy.BuildRequestContract("code");
        Assert.Equal("POST /gw/v1/invoke", code.PreferredEndpoint);
        Assert.DoesNotContain(code.AllowedEndpoints, x => x.Contains("/v1/chat/completions", StringComparison.OrdinalIgnoreCase));
        Assert.Contains("ModelType", code.RequiredParameters);

        var vision = GatewayModelCatalogPolicy.BuildRequestContract("vision");
        Assert.Equal("POST /v1/responses", vision.PreferredEndpoint);
        Assert.Single(vision.AllowedEndpoints, "POST /v1/responses");
        Assert.DoesNotContain(vision.AllowedEndpoints, x => x.Contains("/v1/chat/completions", StringComparison.OrdinalIgnoreCase));

        var generation = GatewayModelCatalogPolicy.BuildRequestContract("generation");
        Assert.Equal("POST /v1/images/generations", generation.PreferredEndpoint);
        Assert.Single(generation.AllowedEndpoints, "POST /v1/images/generations");
        Assert.DoesNotContain(generation.AllowedEndpoints, x => x.Contains("/v1/images/edits", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(generation.AllowedEndpoints, x => x.Contains("/gw/v1/raw", StringComparison.OrdinalIgnoreCase));
        Assert.Contains("prompt", generation.RequiredParameters);
        Assert.Contains("messages", generation.ForbiddenParameters);

        var layering = GatewayModelCatalogPolicy.BuildRequestContract("generation", capabilities: ["image_layering"]);
        Assert.Equal("POST /gw/v1/raw", layering.PreferredEndpoint);
        Assert.False(layering.SupportsAutoFallback);

        var layeringByPublicId = GatewayModelCatalogPolicy.BuildRequestContract("generation", publicId: "image-layering");
        Assert.Equal("POST /gw/v1/raw", layeringByPublicId.PreferredEndpoint);
        Assert.False(layeringByPublicId.SupportsAutoFallback);

        var tts = GatewayModelCatalogPolicy.BuildRequestContract("tts");
        Assert.Equal("POST /gw/v1/raw", tts.PreferredEndpoint);
        Assert.Contains("ExpectedModel", tts.RequiredParameters);
        Assert.Contains("RequestBody.voice", tts.RequiredParameters);
        Assert.Contains("BinaryContent", tts.ResponseMode);
        Assert.DoesNotContain(tts.AllowedEndpoints, x => x.Contains("/v1/audio/speech", StringComparison.OrdinalIgnoreCase));

        var embedding = GatewayModelCatalogPolicy.BuildRequestContract("embedding");
        Assert.Single(embedding.AllowedEndpoints, "POST /gw/v1/raw");
        Assert.Contains("ExpectedModel", embedding.RequiredParameters);

        // 非实时 ASR 必须按实际目标拆分为 Exchange JSON / 物理 chat-audio / 物理 multipart 转写，且禁止跨异构协议自动回退
        Assert.False(GatewayModelCatalogPolicy.SupportsVersionFallbackForModelType("asr"));
        Assert.False(GatewayModelCatalogPolicy.SupportsVersionFallbackForModelType("video-gen"));
        Assert.True(GatewayModelCatalogPolicy.SupportsVersionFallbackForModelType("chat"));

        var asrExchange = GatewayModelCatalogPolicy.BuildRequestContract("asr", primaryTargetKind: "exchange", primaryExchangeTransformerType: "doubao-asr");
        Assert.Equal("gw-native-exchange", asrExchange.Protocol);
        Assert.False(asrExchange.SupportsAutoFallback);
        Assert.Contains("ExpectedModel", asrExchange.RequiredParameters);
        Assert.Contains(asrExchange.RequiredParameters, x => x.Contains("audio_url", StringComparison.Ordinal));

        var asrWhisper = GatewayModelCatalogPolicy.BuildRequestContract("asr", primaryTargetKind: "model", primaryUpstreamModel: "whisper-1", primaryProtocol: "openai");
        Assert.Equal("gw-native-multipart", asrWhisper.Protocol);
        Assert.False(asrWhisper.SupportsAutoFallback);
        Assert.Contains("IsMultipart (true)", asrWhisper.RequiredParameters);
        Assert.Contains(asrWhisper.RequiredParameters, x => x.Contains("/v1/audio/transcriptions", StringComparison.Ordinal));
        Assert.Contains(asrWhisper.RequiredParameters, x => x.Contains("MultipartFiles", StringComparison.Ordinal));

        var asrChatAudio = GatewayModelCatalogPolicy.BuildRequestContract("asr", primaryTargetKind: "model", primaryUpstreamModel: "gpt-4o-audio-preview", primaryProtocol: "openai");
        Assert.Equal("gw-native-chat-audio", asrChatAudio.Protocol);
        Assert.False(asrChatAudio.SupportsAutoFallback);
        Assert.Contains(asrChatAudio.RequiredParameters, x => x.Contains("input_audio", StringComparison.Ordinal));

        // 协议字段为 "unknown" 时按未声明处理，回落到平台类型判定（与 AsrRequestContractPolicy 一致）
        var asrUnknownProto = GatewayModelCatalogPolicy.BuildRequestContract("asr", primaryTargetKind: "model", primaryUpstreamModel: "gpt-4o-audio-preview", primaryProtocol: "unknown", primaryPlatformType: "openai");
        Assert.Equal("gw-native-chat-audio", asrUnknownProto.Protocol);
        Assert.False(asrUnknownProto.SupportsAutoFallback);

        var asrStreamDefault = GatewayModelCatalogPolicy.BuildRequestContract(
            "asr",
            primaryExchangeTransformerType: "doubao-asr-stream",
            isDefaultForType: true);
        Assert.Equal("GET /gw/v1/asr/live", asrStreamDefault.PreferredEndpoint);
        Assert.Equal("gw-websocket", asrStreamDefault.Protocol);
        Assert.Single(asrStreamDefault.AllowedEndpoints, "GET /gw/v1/asr/live");
        Assert.False(asrStreamDefault.SupportsAutoFallback);
        Assert.Contains(asrStreamDefault.RequiredParameters, x => x.Contains("sampleRate:16000", StringComparison.Ordinal));

        var asrStreamPinned = GatewayModelCatalogPolicy.BuildRequestContract(
            "asr",
            primaryExchangeTransformerType: "doubao-asr-stream",
            isDefaultForType: false);
        Assert.Empty(asrStreamPinned.AllowedEndpoints);
        Assert.False(asrStreamPinned.SupportsAutoFallback);

        var videoPhysical = GatewayModelCatalogPolicy.BuildRequestContract("video-gen", primaryTargetKind: "model", primaryProtocol: "openai");
        Assert.Equal("POST /gw/v1/raw", videoPhysical.PreferredEndpoint);
        Assert.Equal("gw-native", videoPhysical.Protocol);
        Assert.False(videoPhysical.SupportsAutoFallback);
        Assert.Single(videoPhysical.AllowedEndpoints, "POST /gw/v1/raw");
        Assert.DoesNotContain(videoPhysical.AllowedEndpoints, x => x.Contains("/requests/{requestId}/status", StringComparison.Ordinal));
        Assert.Contains("ExpectedModel", videoPhysical.RequiredParameters);
        Assert.Contains(videoPhysical.RequiredParameters, x => x.Contains("HttpMethod ('GET' poll)", StringComparison.Ordinal));
        Assert.Contains(videoPhysical.RequiredParameters, x => x.Contains("Resolution.OfferingId", StringComparison.Ordinal));
        Assert.Contains(videoPhysical.RequiredParameters, x => x.Contains("/videos", StringComparison.Ordinal));
        Assert.Contains("/videos/{jobId}", videoPhysical.ResponseMode);
        Assert.DoesNotContain("_gateway_operation", videoPhysical.ResponseMode);
        Assert.DoesNotContain("RequestBody.task_id", videoPhysical.SupportedParameters);

        var videoVolc = GatewayModelCatalogPolicy.BuildRequestContract("video-gen", primaryTargetKind: "exchange", primaryExchangeTransformerType: "volcengine-video");
        Assert.Equal("POST /gw/v1/raw", videoVolc.PreferredEndpoint);
        Assert.Equal("gw-native-exchange", videoVolc.Protocol);
        Assert.False(videoVolc.SupportsAutoFallback);
        Assert.Single(videoVolc.AllowedEndpoints, "POST /gw/v1/raw");
        Assert.Contains("ExpectedModel", videoVolc.RequiredParameters);
        Assert.Contains(videoVolc.RequiredParameters, x => x.Contains("HttpMethod ('GET' poll)", StringComparison.Ordinal));
        Assert.Contains(videoVolc.RequiredParameters, x => x.Contains("RequiredOfferingId", StringComparison.Ordinal) && x.Contains("Resolution.OfferingId", StringComparison.Ordinal));
        Assert.Contains("_gateway_operation", videoVolc.ResponseMode);
        Assert.Contains("RequestBody.task_id", videoVolc.SupportedParameters);

        var videoGenericExchange = GatewayModelCatalogPolicy.BuildRequestContract("video-gen", primaryTargetKind: "exchange", primaryExchangeTransformerType: "passthrough");
        Assert.Equal("POST /gw/v1/raw", videoGenericExchange.PreferredEndpoint);
        Assert.Equal("gw-native-exchange", videoGenericExchange.Protocol);
        Assert.False(videoGenericExchange.SupportsAutoFallback);
        Assert.DoesNotContain("/videos", videoGenericExchange.ResponseMode);
        Assert.Contains(videoGenericExchange.RequiredParameters, x => x.Contains("Resolution.OfferingId", StringComparison.Ordinal));
        Assert.Contains(videoGenericExchange.ForbiddenParameters, x => x.Contains("EndpointPath", StringComparison.Ordinal));
    }

    [Fact]
    public void ExtractVersionTagAndLifecycle_ReturnsStableMetadata()
    {
        Assert.Equal("6.3", GatewayModelCatalogPolicy.ExtractVersionTag("gpt-6.3-astra", "default-chat-curated", GatewayModelCatalogPolicy.BuiltinService));
        Assert.Equal("rolling", GatewayModelCatalogPolicy.ExtractVersionTag(null, "default-chat-curated", GatewayModelCatalogPolicy.BuiltinService));
        Assert.Equal("latest", GatewayModelCatalogPolicy.ExtractVersionTag("claude-opus", "claude-opus", GatewayModelCatalogPolicy.PinnedModel));
        Assert.Equal("2026-03-20", GatewayModelCatalogPolicy.ExtractVersionTag("doubao-seed-2026-03-20", "doubao-seed", GatewayModelCatalogPolicy.PinnedModel));

        Assert.Equal("unavailable", GatewayModelCatalogPolicy.ComputeLifecycle(false, true, false, true));
        Assert.Equal("unavailable", GatewayModelCatalogPolicy.ComputeLifecycle(true, false, false, true));
        Assert.Equal("deprecated", GatewayModelCatalogPolicy.ComputeLifecycle(true, true, true, true));
        Assert.Equal("recommended", GatewayModelCatalogPolicy.ComputeLifecycle(true, true, false, true));
        Assert.Equal("active", GatewayModelCatalogPolicy.ComputeLifecycle(true, true, false, false));

        Assert.True(GatewayModelCatalogPolicy.IsAutoFallbackRequested("auto"));
        Assert.True(GatewayModelCatalogPolicy.IsAutoFallbackRequested("AUTO"));
        Assert.True(GatewayModelCatalogPolicy.IsAutoFallbackRequested("true"));
        Assert.False(GatewayModelCatalogPolicy.IsAutoFallbackRequested("strict"));
        Assert.False(GatewayModelCatalogPolicy.IsAutoFallbackRequested(null));
    }

    [Fact]
    public void ComputeTargetPriority_PromotesNewTargetAheadOfExistingLines()
    {
        var existing = new List<BsonDocument>
        {
            new() { ["_id"] = "off-1", ["Enabled"] = true, ["Priority"] = 100 },
            new() { ["_id"] = "off-2", ["Enabled"] = true, ["Priority"] = 50 },
            new() { ["_id"] = "off-3", ["Enabled"] = false, ["Priority"] = 5 },
        };

        // 停用旧线路时直接用默认主线优先级 100
        Assert.Equal(100, BatchReplaceUpstreamService.ComputeTargetPriority(null, true, existing, null));
        // 保留旧线路作备时必须排在所有已启用旧线路之前（50 - 10 = 40，忽略已停用的 5）
        Assert.Equal(40, BatchReplaceUpstreamService.ComputeTargetPriority(null, false, existing, null));
        // 显式指定优先级时做边界收敛；保留旧线路作备时上界为 9990，保证顺移旧线路（<=10000）严格靠后
        Assert.Equal(0, BatchReplaceUpstreamService.ComputeTargetPriority(-20, false, existing, null));
        Assert.Equal(25, BatchReplaceUpstreamService.ComputeTargetPriority(25, true, existing, null));
        Assert.Equal(9990, BatchReplaceUpstreamService.ComputeTargetPriority(10000, false, existing, null));
        Assert.Equal(10000, BatchReplaceUpstreamService.ComputeTargetPriority(10000, true, existing, null));
    }

    [Fact]
    public void ValidateExchangeModelTypeCompatibility_RejectsMismatchedAliasType()
    {
        var exchange = new BsonDocument
        {
            ["ModelAlias"] = "doubao-seed-tts-3.0",
            ["Models"] = new BsonArray
            {
                new BsonDocument { ["ModelId"] = "doubao-seed-tts-3.0", ["ModelType"] = "tts" },
                new BsonDocument { ["ModelId"] = "doubao-seed-asr-2.0", ["ModelType"] = "asr" },
            },
        };

        Assert.Null(BatchReplaceUpstreamService.ValidateExchangeModelTypeCompatibility("tts", "exchange", exchange, "doubao-seed-tts-3.0"));
        var mismatch = BatchReplaceUpstreamService.ValidateExchangeModelTypeCompatibility("chat", "exchange", exchange, "doubao-seed-tts-3.0");
        Assert.NotNull(mismatch);
        Assert.Contains("tts", mismatch);
        Assert.Null(BatchReplaceUpstreamService.ValidateTargetOfferingHealth(null));
        Assert.Null(BatchReplaceUpstreamService.ValidateTargetOfferingHealth(new BsonDocument { ["HealthStatus"] = 0 }));
        Assert.Null(BatchReplaceUpstreamService.ValidateTargetOfferingHealth(new BsonDocument { ["HealthStatus"] = 1 }));
        var brokenErr = BatchReplaceUpstreamService.ValidateTargetOfferingHealth(new BsonDocument { ["HealthStatus"] = 2 });
        Assert.NotNull(brokenErr);
        Assert.Contains("熔断", brokenErr);
    }

    [Theory]
    [InlineData("priority", false, 2, false)]
    [InlineData("weighted", false, 2, true)]
    [InlineData("round_robin", false, 1, true)]
    [InlineData("least_latency", false, 1, true)]
    [InlineData("weighted", true, 2, false)]
    [InlineData("round_robin", false, 0, false)]
    public void ValidateStandbySemantics_RejectsRetainingOldOfferingsOnNonPriorityStrategies(
        string strategy,
        bool disablePrevious,
        int otherEnabledCount,
        bool shouldReject)
    {
        var error = BatchReplaceUpstreamService.ValidateStandbySemantics(strategy, disablePrevious, otherEnabledCount);
        if (shouldReject)
        {
            Assert.NotNull(error);
            Assert.Contains(strategy, error);
        }
        else
        {
            Assert.Null(error);
        }
    }

    [Fact]
    public void ValidatePostReplacePrimary_RejectsDegradedTargetWhenHealthyStandbyRetained()
    {
        var degradedTarget = new BsonDocument { ["_id"] = "off-target", ["Enabled"] = true, ["Priority"] = 10, ["HealthStatus"] = 1 };
        var healthyTarget = new BsonDocument { ["_id"] = "off-target", ["Enabled"] = true, ["Priority"] = 10, ["HealthStatus"] = 0 };
        var healthyOld = new List<BsonDocument>
        {
            new() { ["_id"] = "off-old", ["Enabled"] = true, ["Priority"] = 100, ["HealthStatus"] = 0 },
        };
        var degradedOld = new List<BsonDocument>
        {
            new() { ["_id"] = "off-old", ["Enabled"] = true, ["Priority"] = 100, ["HealthStatus"] = 1 },
        };

        // priority 策略保留健康旧线路时，降级目标无法成为共享判据队首，必须拒绝
        var err = BatchReplaceUpstreamService.ValidatePostReplacePrimary("priority", disablePreviousOfferings: false, degradedTarget, healthyOld, targetPriority: 10);
        Assert.NotNull(err);
        Assert.Contains("降级态", err);

        // 停用旧线路或旧线路同为降级态、或目标线路健康时均允许
        Assert.Null(BatchReplaceUpstreamService.ValidatePostReplacePrimary("priority", disablePreviousOfferings: true, degradedTarget, healthyOld, targetPriority: 10));
        Assert.Null(BatchReplaceUpstreamService.ValidatePostReplacePrimary("priority", disablePreviousOfferings: false, degradedTarget, degradedOld, targetPriority: 10));
        Assert.Null(BatchReplaceUpstreamService.ValidatePostReplacePrimary("priority", disablePreviousOfferings: false, healthyTarget, healthyOld, targetPriority: 10));
    }

    [Fact]
    public void ReservedPublicId_BlocksStaticCatalogSubpaths()
    {
        Assert.True(GatewayModelCatalogPolicy.IsReservedPublicId("recommendations"));
        Assert.True(GatewayModelCatalogPolicy.IsReservedPublicId("RECOMMENDATIONS"));
        Assert.False(GatewayModelCatalogPolicy.IsReservedPublicId("gpt-6.3-astra"));
        Assert.False(GatewayModelCatalogPolicy.IsReservedPublicId("openai/recommendations"));

        var aliasErr = LogicalModelAliasPolicy.Validate("stable", "default-chat-curated", ["recommendations"]);
        Assert.NotNull(aliasErr);
        Assert.Contains("保留路径", aliasErr);
    }

    [Fact]
    public void SelectCurrentPrimaryAndProtocolNoop_FollowSharedRouteSelection()
    {
        var degradedLowPri = new BsonDocument { ["_id"] = "off-1", ["Enabled"] = true, ["Priority"] = 10, ["HealthStatus"] = 1, ["AvgLatencyMs"] = 50L };
        var healthyHighPri = new BsonDocument { ["_id"] = "off-2", ["Enabled"] = true, ["Priority"] = 100, ["HealthStatus"] = 0, ["AvgLatencyMs"] = 800L };
        var healthyFast = new BsonDocument { ["_id"] = "off-3", ["Enabled"] = true, ["Priority"] = 200, ["HealthStatus"] = 0, ["AvgLatencyMs"] = 120L };

        // priority 下健康档优先于低 Priority 降级线路
        var priorityPrimary = BatchReplaceUpstreamService.SelectCurrentPrimaryOffering("priority", [degradedLowPri, healthyHighPri]);
        Assert.Equal("off-2", priorityPrimary?.GetValue("_id").AsString);

        // least_latency 下健康线路里选 AvgLatencyMs 最低者
        var latencyPrimary = BatchReplaceUpstreamService.SelectCurrentPrimaryOffering("least_latency", [degradedLowPri, healthyHighPri, healthyFast]);
        Assert.Equal("off-3", latencyPrimary?.GetValue("_id").AsString);

        // 若请求显式更新 Protocol 且与现有主线不一致，不能被当成 noop 跳过
        var currentLine = new BsonDocument { ["_id"] = "off-1", ["Enabled"] = true, ["Priority"] = 10, ["Protocol"] = "openai" };
        Assert.True(BatchReplaceUpstreamService.IsAlreadyPrimaryAndClean(currentLine, "priority", true, [], normalizedProtocol: null));
        Assert.True(BatchReplaceUpstreamService.IsAlreadyPrimaryAndClean(currentLine, "priority", true, [], normalizedProtocol: "openai"));
        Assert.False(BatchReplaceUpstreamService.IsAlreadyPrimaryAndClean(currentLine, "priority", true, [], normalizedProtocol: "anthropic"));

        // 指向已停用物理模型/平台的线路不可路由，预览主线与主备校验必须跳过它
        var unusableLowPri = new BsonDocument { ["_id"] = "off-dead", ["Enabled"] = true, ["Priority"] = 1, ["HealthStatus"] = 0 };
        var usableFallback = new BsonDocument { ["_id"] = "off-live", ["Enabled"] = true, ["Priority"] = 50, ["HealthStatus"] = 0 };
        bool Usable(BsonDocument doc) => doc.GetValue("_id").AsString != "off-dead";
        var primarySkippingDead = BatchReplaceUpstreamService.SelectCurrentPrimaryOffering("priority", [unusableLowPri, usableFallback], Usable);
        Assert.Equal("off-live", primarySkippingDead?.GetValue("_id").AsString);
        Assert.Null(BatchReplaceUpstreamService.ValidatePostReplacePrimary("weighted", disablePreviousOfferings: false, usableFallback, [unusableLowPri], targetPriority: 10, Usable));
    }

    [Fact]
    public void MarkVersionFallback_PropagatesFallbackMetadataToRetryCandidates()
    {
        var primary = new ModelResolutionResult
        {
            Success = true,
            ExpectedModel = "gpt-6.3-astra",
            LogicalModelPublicId = "gpt-6.3-astra",
            ActualModel = "gpt-6.3-astra",
            OfferingId = "off-primary",
            RetryCandidates =
            [
                new ModelResolutionResult
                {
                    Success = true,
                    ExpectedModel = "gpt-6.3-astra",
                    LogicalModelPublicId = "gpt-6.3-astra",
                    ActualModel = "gpt-6.3-astra",
                    OfferingId = "off-backup",
                },
            ],
        };

        var marked = ModelResolver.MarkVersionFallback(primary, "gpt-5.0-old", "configured_successor:gpt-5.0-old->gpt-6.3-astra");
        Assert.True(marked.IsFallback);
        Assert.Equal("gpt-5.0-old", marked.ExpectedModel);
        Assert.Equal("configured_successor:gpt-5.0-old->gpt-6.3-astra", marked.FallbackReason);

        var retry = Assert.Single(marked.RetryCandidates!);
        Assert.True(retry.IsFallback);
        Assert.Equal("gpt-5.0-old", retry.ExpectedModel);
        Assert.Equal("gpt-6.3-astra", retry.LogicalModelPublicId);
        Assert.Equal("configured_successor:gpt-5.0-old->gpt-6.3-astra", retry.FallbackReason);

        // 已停用但带调用方白名单的源模型对越权调用方必须保持 fail-closed，不能经由版本回退绕过授权
        var restrictedDisabled = new PrdAgent.Core.Models.GatewayLogicalModel
        {
            PublicId = "private-disabled-model",
            Enabled = false,
            ModelType = "chat",
            AllowedAppCallerCodes = ["allowed.caller::chat"],
        };
        Assert.False(ModelResolver.CanFallbackFromRequestedModel(restrictedDisabled, "other.caller::chat"));
        Assert.True(ModelResolver.CanFallbackFromRequestedModel(restrictedDisabled, "allowed.caller::chat"));
    }

    [Fact]
    public void FrontendBatchReplacePanel_MatchesBackendDtoContract()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, ".git")) && !File.Exists(Path.Combine(dir.FullName, ".git")))
            dir = dir.Parent;
        Assert.NotNull(dir);

        var types = File.ReadAllText(Path.Combine(dir!.FullName, "llmgw", "web", "src", "lib", "types.ts"));
        var panel = File.ReadAllText(Path.Combine(dir.FullName, "llmgw", "web", "src", "components", "a3", "BatchReplaceUpstreamPanel.tsx"));
        var catalog = File.ReadAllText(Path.Combine(dir.FullName, "llmgw", "serving", "GatewayModelCatalogEndpoint.cs"));

        // 前端必须使用后端真实的 BatchReplaceUpstreamResult / BatchReplaceUpstreamItemResult 字段名
        Assert.Contains("plannedCount:", types);
        Assert.Contains("boundCallerCount:", types);
        Assert.Contains("previousUpstreamModel?:", types);
        Assert.Contains("targetUpstreamModel:", types);
        Assert.Contains("targetLabel:", types);
        Assert.Contains("preview.plannedCount", panel);
        Assert.Contains("item.boundCallerCount", panel);
        Assert.Contains("item.previousUpstreamModel", panel);
        Assert.Contains("item.targetUpstreamModel", panel);
        Assert.DoesNotContain("boundCallers", panel);
        Assert.DoesNotContain("previousPrimaryUpstream", panel);
        Assert.DoesNotContain("nextPrimaryUpstream", panel);

        // /v1/models 必须区分显式 fallback_target 与 opt-in auto_fallback_target，不把未配置的默认误报成必然回退
        Assert.Contains("[\"fallback_target\"] = configuredFallback", catalog);
        Assert.Contains("[\"auto_fallback_target\"] = autoFallbackTarget", catalog);
        Assert.Contains("OrderRoutesByStrategy(", catalog);
        Assert.Contains("GatewayRouteSelection.QueueByStrategy(", catalog);

        // 提升既有线路时绝不强行重置 HealthStatus / ConsecutiveFailures（避免绕过熔断半开恢复）
        var service = File.ReadAllText(Path.Combine(dir.FullName, "llmgw", "console-api", "LogicalModels", "BatchReplaceUpstreamService.cs"));
        var promoteStart = service.IndexOf("if (matchedExisting is not null)", StringComparison.Ordinal);
        var promoteEnd = service.IndexOf("else\n                {", promoteStart, StringComparison.Ordinal);
        if (promoteEnd < 0) promoteEnd = service.IndexOf("else\r\n                {", promoteStart, StringComparison.Ordinal);
        Assert.True(promoteStart > 0 && promoteEnd > promoteStart);
        var promoteBlock = service[promoteStart..promoteEnd];
        Assert.DoesNotContain("\"HealthStatus\"", promoteBlock);
        Assert.DoesNotContain("\"ConsecutiveFailures\"", promoteBlock);

        // /gw/v1/raw 与 OpenAI raw compat 幂等重放分支也必须恢复版本回退响应头
        var endpoints = File.ReadAllText(Path.Combine(dir.FullName, "llmgw", "serving", "GatewayHttpEndpoints.cs"));
        Assert.Contains("ApplyFallbackResponseHeaders(http, request.ExpectedModel ?? replay?.Resolution?.ExpectedModel, replay?.Resolution);", endpoints);
        Assert.Contains("ApplyFallbackResponseHeaders(http, request.ExpectedModel ?? replay.Resolution?.ExpectedModel, replay.Resolution);", endpoints);
    }
}
