using System.Net;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGatewayHost;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 公开模型推荐查询接口（/v1/models/recommendations）与安全版本回退 HTTP 契约单测（in-process TestServer，非 Integration）。
/// </summary>
public class GatewayModelCatalogRecommendationsTests
{
    private const string TestGatewayKey = "test-recommendations-key";

    [Fact]
    public void ProjectRecommendations_FiltersSortsAndProjectsDefaults()
    {
        var catalog = new JsonObject
        {
            ["object"] = "list",
            ["data"] = new JsonArray
            {
                new JsonObject
                {
                    ["id"] = "gpt-5.0-legacy",
                    ["object"] = "model",
                    ["model_type"] = "chat",
                    ["classification"] = GatewayModelCatalogPolicy.PinnedModel,
                    ["deprecated"] = true,
                    ["lifecycle"] = "deprecated",
                    ["is_default_for_type"] = false,
                    ["recommended_rank"] = 1,
                    ["request_contract"] = GatewayModelCatalogEndpoint.SerializeContract(
                        GatewayModelCatalogPolicy.BuildRequestContract("chat")),
                },
                new JsonObject
                {
                    ["id"] = "default-chat-curated",
                    ["object"] = "model",
                    ["model_type"] = "chat",
                    ["classification"] = GatewayModelCatalogPolicy.BuiltinService,
                    ["deprecated"] = false,
                    ["lifecycle"] = "recommended",
                    ["is_default_for_type"] = true,
                    ["recommended_rank"] = 2,
                    ["request_contract"] = GatewayModelCatalogEndpoint.SerializeContract(
                        GatewayModelCatalogPolicy.BuildRequestContract("chat")),
                },
                new JsonObject
                {
                    ["id"] = "gpt-6.3-astra",
                    ["object"] = "model",
                    ["model_type"] = "chat",
                    ["classification"] = GatewayModelCatalogPolicy.PinnedModel,
                    ["deprecated"] = false,
                    ["lifecycle"] = "recommended",
                    ["is_default_for_type"] = false,
                    ["recommended_rank"] = 1,
                    ["request_contract"] = GatewayModelCatalogEndpoint.SerializeContract(
                        GatewayModelCatalogPolicy.BuildRequestContract("chat")),
                },
                new JsonObject
                {
                    ["id"] = "gpt-image-2.6-flare",
                    ["object"] = "model",
                    ["model_type"] = "generation",
                    ["classification"] = GatewayModelCatalogPolicy.PinnedModel,
                    ["deprecated"] = false,
                    ["lifecycle"] = "active",
                    ["is_default_for_type"] = false,
                    ["request_contract"] = GatewayModelCatalogEndpoint.SerializeContract(
                        GatewayModelCatalogPolicy.BuildRequestContract("generation")),
                },
            },
        };

        var chatOnly = GatewayModelCatalogEndpoint.ProjectRecommendations(
            catalog, modelType: "chat", classification: null, includeDeprecated: false);
        var chatItems = chatOnly["data"]!.AsArray();
        chatItems.Count.ShouldBe(2);
        chatItems[0]!["id"]!.GetValue<string>().ShouldBe("gpt-6.3-astra");
        chatItems[0]!["object"]!.GetValue<string>().ShouldBe("model_recommendation");
        chatItems[1]!["id"]!.GetValue<string>().ShouldBe("default-chat-curated");
        chatOnly["recommended_defaults"]!["chat"]!.GetValue<string>().ShouldBe("default-chat-curated");
        chatOnly["api_version"]!.GetValue<string>().ShouldBe(GatewayModelCatalogPolicy.RecommendationsApiVersion);
        chatOnly["auto_fallback_header"]!.GetValue<string>().ShouldContain("X-Gateway-Model-Fallback");

        // includeDeprecated=true 时旧版排在末尾，不挤占最新推荐首位
        var withDeprecated = GatewayModelCatalogEndpoint.ProjectRecommendations(
            catalog, modelType: "chat", classification: null, includeDeprecated: true);
        var withDepItems = withDeprecated["data"]!.AsArray();
        withDepItems.Count.ShouldBe(3);
        withDepItems[2]!["id"]!.GetValue<string>().ShouldBe("gpt-5.0-legacy");

        // 按 classification 过滤仅返回内置标准服务
        var builtinOnly = GatewayModelCatalogEndpoint.ProjectRecommendations(
            catalog, modelType: null, classification: GatewayModelCatalogPolicy.BuiltinService, includeDeprecated: false);
        builtinOnly["data"]!.AsArray().Count.ShouldBe(1);
        builtinOnly["data"]![0]!["id"]!.GetValue<string>().ShouldBe("default-chat-curated");
    }

    [Fact]
    public void TaskRoutePolicy_MarksRecommendationsAsReadOnly()
    {
        GatewayTaskRoutePolicy.IsReadOnlyOperation("GET", "/v1/models/recommendations").ShouldBeTrue();
        GatewayTaskRoutePolicy.IsReadOnlyOperation("GET", "/gw/v1/models/recommendations").ShouldBeTrue();
        GatewayTaskRoutePolicy.IsReadOnlyOperation("POST", "/v1/models/recommendations").ShouldBeFalse();
    }

    [Theory]
    [InlineData("/v1/models/recommendations")]
    [InlineData("/gw/v1/models/recommendations")]
    public async Task RecommendationsEndpoints_RejectMissingKeyWith401(string path)
    {
        await using var app = BuildHost(new RecordingGateway(null));
        await app.StartAsync();
        try
        {
            var response = await app.GetTestClient().GetAsync(path);
            response.StatusCode.ShouldBe(HttpStatusCode.Unauthorized);
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task RecommendationsEndpoint_WinsRouteOrderAndValidatesClassification()
    {
        await using var app = BuildHost(new RecordingGateway(null));
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/models/recommendations?classification=bogus");
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);
            var response = await app.GetTestClient().SendAsync(req);

            // 若被 /v1/models/{**modelId} 吞掉会返回 404；返回 400 + INVALID_CLASSIFICATION 证明路由顺序正确。
            response.StatusCode.ShouldBe(HttpStatusCode.BadRequest);
            var body = await response.Content.ReadAsStringAsync();
            body.ShouldContain("INVALID_CLASSIFICATION");
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task RecommendationsEndpoint_RejectsCallerOutsideKeyScopeWith403()
    {
        var scoped = new FixedScopedKeyAuthorizer(["allowed.app::chat"]);
        await using var app = BuildHost(new RecordingGateway(null), keyAuthorizer: scoped);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, "/v1/models/recommendations");
            req.Headers.Add("X-Gateway-Key", "scoped-key");
            req.Headers.Add("X-Gateway-App-Caller", "other.app::chat");
            var response = await app.GetTestClient().SendAsync(req);

            response.StatusCode.ShouldBe(HttpStatusCode.Forbidden);
            (await response.Content.ReadAsStringAsync()).ShouldContain("APP_CALLER_NOT_AUTHORIZED");
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task ChatCompletions_PropagatesAutoFallbackOptInAndEmitsFallbackHeaders()
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: true);
        await using var app = BuildHost(stubGateway, contextAccessor: accessor);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/v1/chat/completions")
            {
                Content = new StringContent(
                    "{\"model\":\"gpt-5.0-old\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}",
                    Encoding.UTF8,
                    "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);
            req.Headers.Add(GatewayModelCatalogPolicy.FallbackHeaderName, GatewayModelCatalogPolicy.FallbackHeaderAutoValue);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            stubGateway.ObservedAllowVersionFallback.ShouldBeTrue();
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackAppliedHeader).ShouldContain("true");
            response.Headers.GetValues(GatewayModelCatalogPolicy.RequestedModelHeader).ShouldContain("gpt-5.0-old");
            response.Headers.GetValues(GatewayModelCatalogPolicy.ActualModelHeader).ShouldContain("gpt-6.3-astra");
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackReasonHeader).ShouldContain("auto_type_default:gpt-5.0-old->gpt-6.3-astra");
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task ChatCompletions_WithoutFallbackHeader_KeepsOptInFalseAndOmitsFallbackHeaders()
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: false);
        await using var app = BuildHost(stubGateway, contextAccessor: accessor);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/v1/chat/completions")
            {
                Content = new StringContent(
                    "{\"model\":\"gpt-6.3-astra\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}",
                    Encoding.UTF8,
                    "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            stubGateway.ObservedAllowVersionFallback.ShouldBeFalse();
            response.Headers.Contains(GatewayModelCatalogPolicy.FallbackAppliedHeader).ShouldBeFalse();
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Theory]
    [InlineData("/v1/responses", "{\"model\":\"gpt-5.0-old\",\"input\":\"hi\",\"stream\":true}", "response.created")]
    [InlineData("/v1/messages", "{\"model\":\"gpt-5.0-old\",\"max_tokens\":64,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"stream\":true}", "message_start")]
    public async Task StreamingCompatEndpoints_EmitFallbackHeadersAndActualModelBeforeFirstSseEvent(
        string path,
        string payload,
        string expectedEvent)
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: true);
        await using var app = BuildHost(stubGateway, contextAccessor: accessor);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);
            req.Headers.Add(GatewayModelCatalogPolicy.FallbackHeaderName, GatewayModelCatalogPolicy.FallbackHeaderAutoValue);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackAppliedHeader).ShouldContain("true");
            response.Headers.GetValues(GatewayModelCatalogPolicy.RequestedModelHeader).ShouldContain("gpt-5.0-old");
            response.Headers.GetValues(GatewayModelCatalogPolicy.ActualModelHeader).ShouldContain("gpt-6.3-astra");
            var body = await response.Content.ReadAsStringAsync();
            body.ShouldContain(expectedEvent);
            body.ShouldContain("gpt-6.3-astra");
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task NativeStreamEndpoint_EmitsFallbackHeadersBeforeFirstSseChunk()
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: true);
        await using var app = BuildHost(stubGateway, contextAccessor: accessor);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/gw/v1/stream")
            {
                Content = new StringContent(
                    "{\"AppCallerCode\":\"test.code::stream\",\"ModelType\":\"code\",\"ExpectedModel\":\"gpt-5.0-old\",\"RequestBody\":{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}}",
                    Encoding.UTF8,
                    "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);
            req.Headers.Add(GatewayModelCatalogPolicy.FallbackHeaderName, GatewayModelCatalogPolicy.FallbackHeaderAutoValue);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            stubGateway.ObservedAllowVersionFallback.ShouldBeTrue();
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackAppliedHeader).ShouldContain("true");
            response.Headers.GetValues(GatewayModelCatalogPolicy.RequestedModelHeader).ShouldContain("gpt-5.0-old");
            response.Headers.GetValues(GatewayModelCatalogPolicy.ActualModelHeader).ShouldContain("gpt-6.3-astra");
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackReasonHeader).ShouldContain("auto_type_default:gpt-5.0-old->gpt-6.3-astra");
            var body = await response.Content.ReadAsStringAsync();
            body.ShouldContain("gpt-6.3-astra");
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task ChatCompletions_SanitizesNonAsciiAndControlCharsInFallbackHeaders()
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: true);
        await using var app = BuildHost(stubGateway, contextAccessor: accessor);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/v1/chat/completions")
            {
                Content = new StringContent(
                    "{\"model\":\"旧模型-5.0\\uD83D\\uDE80\\r\\n\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}",
                    Encoding.UTF8,
                    "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", TestGatewayKey);
            req.Headers.Add(GatewayModelCatalogPolicy.FallbackHeaderName, GatewayModelCatalogPolicy.FallbackHeaderAutoValue);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            response.Headers.GetValues(GatewayModelCatalogPolicy.FallbackAppliedHeader).ShouldContain("true");
            var requestedHeader = response.Headers.GetValues(GatewayModelCatalogPolicy.RequestedModelHeader).Single();
            requestedHeader.ShouldNotContain("\r");
            requestedHeader.ShouldNotContain("\n");
            requestedHeader.All(ch => ch >= 0x20 && ch <= 0x7E).ShouldBeTrue();
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Theory]
    [InlineData(true, "{\"model\":\"default-chat-curated\",\"input\":\"hi\"}")]
    [InlineData(false, "{\"model\":\"default-chat-curated\",\"model_fallback\":\"auto\",\"input\":\"hi\"}")]
    public async Task TaskSidecarRuntimeGrant_RejectsVersionFallbackOverride(bool useHeader, string payload)
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: true);
        var grant = new GatewayRuntimeGrantRecord
        {
            Id = "grant-fallback-denied",
            TenantId = "tenant-test",
            Purpose = GatewayRuntimeGrantPurposePolicy.TaskSidecar,
            AppCallerCode = "web-hosting::chat",
            RunId = "run-1",
            UserId = "user-1",
            Model = "default-chat-curated",
            KeyHash = "hash",
            MaxCalls = 5,
            ExpiresAt = DateTime.UtcNow.AddMinutes(5),
        };
        await using var app = BuildHost(
            stubGateway,
            contextAccessor: accessor,
            keyAuthorizer: new FixedScopedKeyAuthorizer(["web-hosting::chat"], grant),
            runtimeGrantCallCounter: new AllowAllRuntimeGrantCallCounter(),
            runtimeGrant: grant);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/v1/responses")
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", "gwrg_test_token");
            if (useHeader)
                req.Headers.Add(GatewayModelCatalogPolicy.FallbackHeaderName, GatewayModelCatalogPolicy.FallbackHeaderAutoValue);

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.Forbidden);
            (await response.Content.ReadAsStringAsync()).ShouldContain("GATEWAY_RUNTIME_GRANT_MODEL_DENIED");
            stubGateway.ObservedAllowVersionFallback.ShouldBeFalse();
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public async Task TaskSidecarRuntimeGrant_OrdinaryRequestForbidsAllVersionFallbackIncludingConfiguredSuccessors()
    {
        var accessor = new LLMRequestContextAccessor();
        var stubGateway = new RecordingGateway(accessor, emitFallback: false);
        var grant = new GatewayRuntimeGrantRecord
        {
            Id = "grant-forbid-fallback",
            TenantId = "tenant-test",
            Purpose = GatewayRuntimeGrantPurposePolicy.TaskSidecar,
            AppCallerCode = "web-hosting::chat",
            RunId = "run-2",
            UserId = "user-1",
            Model = "default-chat-curated",
            KeyHash = "hash",
            MaxCalls = 5,
            ExpiresAt = DateTime.UtcNow.AddMinutes(5),
        };
        await using var app = BuildHost(
            stubGateway,
            contextAccessor: accessor,
            keyAuthorizer: new FixedScopedKeyAuthorizer(["web-hosting::chat"], grant),
            runtimeGrantCallCounter: new AllowAllRuntimeGrantCallCounter(),
            runtimeGrant: grant);
        await app.StartAsync();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, "/v1/responses")
            {
                Content = new StringContent("{\"model\":\"default-chat-curated\",\"input\":\"hi\"}", Encoding.UTF8, "application/json"),
            };
            req.Headers.Add("X-Gateway-Key", "gwrg_test_token");

            var response = await GatewayAuthorizedTaskFixture.Client(app).SendAsync(req);
            response.StatusCode.ShouldBe(HttpStatusCode.OK);
            stubGateway.ObservedAllowVersionFallback.ShouldBeFalse();
            stubGateway.ObservedForbidVersionFallback.ShouldBeTrue();
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public void ProjectRecommendations_PrefersCallerDefaultOverTypeDefault()
    {
        var catalog = new JsonObject
        {
            ["object"] = "list",
            ["data"] = new JsonArray
            {
                new JsonObject
                {
                    ["id"] = "default-chat-curated",
                    ["model_type"] = "chat",
                    ["classification"] = GatewayModelCatalogPolicy.BuiltinService,
                    ["is_default_for_type"] = true,
                    ["is_default_for_caller"] = false,
                    ["deprecated"] = false,
                },
                new JsonObject
                {
                    ["id"] = "caller-claimed-chat",
                    ["model_type"] = "chat",
                    ["classification"] = GatewayModelCatalogPolicy.BuiltinService,
                    ["is_default_for_type"] = false,
                    ["is_default_for_caller"] = true,
                    ["deprecated"] = false,
                },
            },
        };

        var result = GatewayModelCatalogEndpoint.ProjectRecommendations(catalog, modelType: "chat");
        result["recommended_defaults"]!["chat"]!.GetValue<string>().ShouldBe("caller-claimed-chat");
        result["data"]!.AsArray()[0]!["id"]!.GetValue<string>().ShouldBe("caller-claimed-chat");
    }

    [Fact]
    public void SelectUnnamedCatcher_MatchesClaimedCallerCaseInsensitively()
    {
        var typeDefault = new GatewayLogicalModel
        {
            Id = "lm-default",
            PublicId = "default-asr",
            ModelType = "asr",
            DisplayOrder = 1,
            IsDefaultForType = true,
            DefaultForAppCallerCodes = [],
        };
        var claimed = new GatewayLogicalModel
        {
            Id = "lm-claimed",
            PublicId = "doubao-asr-live",
            ModelType = "asr",
            DisplayOrder = 2,
            IsDefaultForType = false,
            DefaultForAppCallerCodes = ["Voice-Studio.Live::ASR"],
        };

        var picked = GatewayServingReadinessProbe.SelectUnnamedCatcher(
            [typeDefault, claimed],
            "voice-studio.live::asr");
        picked.ShouldNotBeNull();
        picked.Id.ShouldBe("lm-claimed");

        var fallbackToTypeDefault = GatewayServingReadinessProbe.SelectUnnamedCatcher(
            [typeDefault, claimed],
            "other-app::asr");
        fallbackToTypeDefault.ShouldNotBeNull();
        fallbackToTypeDefault.Id.ShouldBe("lm-default");
    }

    private static WebApplication BuildHost(
        ILlmGateway gateway,
        ILLMRequestContextAccessor? contextAccessor = null,
        IGatewayScopedKeyAuthorizer? keyAuthorizer = null,
        IGatewayRuntimeGrantCallCounter? runtimeGrantCallCounter = null,
        GatewayRuntimeGrantRecord? runtimeGrant = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseTestServer();
        builder.Services.ConfigureHttpJsonOptions(o => o.SerializerOptions.PropertyNamingPolicy = null);
        builder.Services.AddSingleton(gateway);
        builder.Services.AddSingleton<ILLMRequestContextAccessor>(contextAccessor ?? new LLMRequestContextAccessor());
        builder.Services.AddSingleton<IHttpContextAccessor>(new HttpContextAccessor());
        builder.Services.AddSingleton<GatewayCancellationRegistry>();
        if (keyAuthorizer is not null)
            builder.Services.AddSingleton(keyAuthorizer);
        if (runtimeGrantCallCounter is not null)
            builder.Services.AddSingleton(runtimeGrantCallCounter);

        GatewayAuthorizedTaskFixture.Register(builder.Services, runtimeGrant);
        var app = builder.Build();
        var pascalJson = new JsonSerializerOptions
        {
            PropertyNamingPolicy = null,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        };
        app.MapGatewayServingEndpoints(pascalJson, TestGatewayKey, "recommendations-contract-test");
        return app;
    }

    private sealed class AllowAllRuntimeGrantCallCounter : IGatewayRuntimeGrantCallCounter
    {
        public Task<GatewayRuntimeGrantCallAdmission> TryReserveAsync(
            GatewayRuntimeGrantRecord grant, GatewayRuntimeGrantCallRequest request, CancellationToken ct)
            => Task.FromResult(new GatewayRuntimeGrantCallAdmission(true, StatusCodes.Status200OK, string.Empty, "ok"));

        public Task FinalizeAsync(
            GatewayRuntimeGrantRecord grant, string requestId, GatewayTokenUsage? usage, string outcomeCode, CancellationToken ct)
            => Task.CompletedTask;

        public Task<GatewayRuntimeGrantCallAdmission> TryReserveTaskAsync(GatewayTaskBudgetRequest request, CancellationToken ct)
            => Task.FromResult(new GatewayRuntimeGrantCallAdmission(true, StatusCodes.Status200OK, string.Empty, "ok"));

        public Task FinalizeTaskAsync(GatewayTaskBudgetRequest request, GatewayTokenUsage? usage, string outcomeCode, CancellationToken ct)
            => Task.CompletedTask;

        public Task<GatewayTaskBudgetPolicy?> ResolveTaskPolicyAsync(
            string scopeId, string tenantId, string userId, string runId, string appCallerCode, CancellationToken ct)
            => Task.FromResult<GatewayTaskBudgetPolicy?>(null);
    }

    private sealed class FixedScopedKeyAuthorizer : IGatewayScopedKeyAuthorizer
    {
        private readonly IReadOnlyList<string> _allowedCallers;
        private readonly GatewayRuntimeGrantRecord? _runtimeGrant;

        public FixedScopedKeyAuthorizer(IReadOnlyList<string> allowedCallers, GatewayRuntimeGrantRecord? runtimeGrant = null)
        {
            _allowedCallers = allowedCallers;
            _runtimeGrant = runtimeGrant;
        }

        public Task<GatewayKeyAuthorization> AuthorizeAsync(
            string providedKey,
            string legacySharedKey,
            string sourceSystem,
            string appCallerCode,
            string ingressProtocol,
            string requiredScope,
            IPAddress? remoteIp,
            CancellationToken ct,
            bool allowSingleAppCallerInference = false,
            string? requestPath = null)
        {
            return Task.FromResult(new GatewayKeyAuthorization(
                true,
                true,
                200,
                string.Empty,
                "allowed",
                "sk-1",
                "tenant-test",
                null,
                ClientCode: "test-client",
                Environment: "test",
                KeyPrefixSnapshot: "gw_test",
                ResolvedAppCallerCode: _allowedCallers.FirstOrDefault(),
                AuthorizedAppCallerCodes: _allowedCallers,
                RuntimeGrant: _runtimeGrant));
        }
    }

    private sealed class RecordingGateway : ILlmGateway
    {
        private readonly ILLMRequestContextAccessor? _accessor;
        private readonly bool _emitFallback;

        public bool ObservedAllowVersionFallback { get; private set; }
        public bool ObservedForbidVersionFallback { get; private set; }

        public RecordingGateway(ILLMRequestContextAccessor? accessor, bool emitFallback = false)
        {
            _accessor = accessor;
            _emitFallback = emitFallback;
        }

        public Task<GatewayResponse> SendAsync(GatewayRequest request, CancellationToken ct = default)
        {
            ObservedAllowVersionFallback = _accessor?.Current?.AllowVersionFallback == true;
            ObservedForbidVersionFallback = _accessor?.Current?.ForbidVersionFallback == true;
            var resolution = new GatewayModelResolution
            {
                ExpectedModel = request.ExpectedModel,
                LogicalModelPublicId = _emitFallback ? "gpt-6.3-astra" : request.ExpectedModel,
                ActualModel = "gpt-6.3-astra",
                ActualPlatformName = "OpenAI",
                IsFallback = _emitFallback,
                FallbackReason = _emitFallback ? $"auto_type_default:{request.ExpectedModel}->gpt-6.3-astra" : null,
            };
            return Task.FromResult(new GatewayResponse
            {
                Success = true,
                StatusCode = 200,
                Content = "ok",
                Resolution = resolution,
                TokenUsage = new GatewayTokenUsage { InputTokens = 10, OutputTokens = 5 },
            });
        }

        public async IAsyncEnumerable<GatewayStreamChunk> StreamAsync(
            GatewayRequest request,
            [EnumeratorCancellation] CancellationToken ct = default)
        {
            ObservedAllowVersionFallback = _accessor?.Current?.AllowVersionFallback == true;
            var resolution = new GatewayModelResolution
            {
                ExpectedModel = request.ExpectedModel,
                LogicalModelPublicId = _emitFallback ? "gpt-6.3-astra" : request.ExpectedModel,
                ActualModel = "gpt-6.3-astra",
                ActualPlatformName = "OpenAI",
                IsFallback = _emitFallback,
                FallbackReason = _emitFallback ? $"auto_type_default:{request.ExpectedModel}->gpt-6.3-astra" : null,
            };
            yield return GatewayStreamChunk.Start(resolution);
            yield return GatewayStreamChunk.Text("ok");
            yield return GatewayStreamChunk.Done("stop", new GatewayTokenUsage { InputTokens = 10, OutputTokens = 5 });
            await Task.CompletedTask;
        }

        public Task<GatewayRawResponse> SendRawWithResolutionAsync(GatewayRawRequest request, GatewayModelResolution resolution, CancellationToken ct = default)
            => throw new NotImplementedException();

        public Task<GatewayModelResolution> ResolveModelAsync(string appCallerCode, string modelType, string? expectedModel = null, string? pinnedPlatformId = null, string? pinnedModelId = null, CancellationToken ct = default)
            => throw new NotImplementedException();

        public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(string appCallerCode, string modelType, CancellationToken ct = default)
            => Task.FromResult(new List<AvailableModelPool>());

        public ILLMClient CreateClient(string appCallerCode, string modelType, int maxTokens = 4096, double temperature = 0.2, bool includeThinking = false, string? expectedModel = null, string? pinnedPlatformId = null, string? pinnedModelId = null)
            => throw new NotImplementedException();
    }
}
