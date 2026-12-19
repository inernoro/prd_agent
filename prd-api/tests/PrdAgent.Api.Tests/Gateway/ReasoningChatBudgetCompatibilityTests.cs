using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGatewayHost;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>真实网关发送到内存 HTTP 替身；不访问供应商、不消费额度。</summary>
public sealed class ReasoningChatBudgetCompatibilityTests
{
    [Theory]
    [InlineData(AppCallerRegistry.EmergenceExplorer.Explore.Chat)]
    [InlineData(AppCallerRegistry.EmergenceExplorer.Emerge.Chat)]
    public async Task Emergence_AstraStreamsWithDefaultSampling(string caller)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, "gpt-6.3-astra");
        var run = new EmergenceRun { Prompt = "写四项方案首页，怎么写？" };
        var messages = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = run.Prompt });
        var request = EmergenceRunner.BuildRequest(run, messages, caller);
        Assert.Equal(caller, request.AppCallerCode);
        Assert.Equal(run.Id, request.Context!.RunId);
        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
        Assert.Equal(1, transport.Calls);
        Assert.False(transport.Body!.ContainsKey("temperature"));
        Assert.Equal("gpt-6.3-astra", transport.Body["model"]!.GetValue<string>());
        Assert.Equal(run.Prompt, transport.Body["messages"]![0]!["content"]!.GetValue<string>());
        Assert.DoesNotContain(chunks, c => c.Type == GatewayChunkType.Error);
        Assert.Contains(chunks, c => c.Content == "合成结果");
    }

    public static IEnumerable<object?[]> StrictGpt56Cases()
    {
        foreach (var route in new[] { "native-json", "native-stream", "raw-json", "raw-stream" })
        foreach (var explicitEffort in new[] { false, true })
        foreach (bool? support in new bool?[] { null, false, true })
            yield return new object?[] { route, explicitEffort, support };
    }

    [Theory]
    [MemberData(nameof(StrictGpt56Cases))]
    public async Task StrictGpt56_DistinguishesCallerParametersFromGatewayDefaults(
        string route, bool explicitEffort, bool? support)
    {
        var transport = new StrictReasoningUpstream();
        var capabilities = new Dictionary<string, bool>();
        if (support.HasValue) capabilities["reasoning_effort"] = support.Value;
        var gateway = Gateway(transport, "gpt-5.6-sol", capabilities);
        var stream = route.EndsWith("stream", StringComparison.Ordinal);
        var body = new JsonObject
        {
            ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "合成验收" }),
            ["max_tokens"] = 128, ["stream"] = stream
        };
        if (explicitEffort) body["reasoning_effort"] = "low";
        var original = body.ToJsonString();
        var context = new GatewayRequestContext { ParameterPolicy = "strict-require" };
        bool success;
        string? code;
        if (route.StartsWith("raw", StringComparison.Ordinal))
        {
            var resolution = await gateway.ResolveModelAsync(AppCallerRegistry.Desktop.Arena.BattleChat, ModelTypes.Chat);
            var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
            {
                AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat, ModelType = ModelTypes.Chat,
                EndpointPath = "/chat/completions", RequestBody = body, Context = context
            }, resolution);
            success = response.Success; code = response.ErrorCode;
        }
        else
        {
            var request = new GatewayRequest
            {
                AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat, ModelType = ModelTypes.Chat,
                RequestBody = body, Context = context
            };
            if (stream)
            {
                var chunks = new List<GatewayStreamChunk>();
                await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
                var error = chunks.FirstOrDefault(x => x.Type == GatewayChunkType.Error);
                success = error is null; code = error?.ErrorCode;
                if (success) Assert.Contains(chunks, x => x.Content == "合成结果");
            }
            else
            {
                var response = await gateway.SendAsync(request);
                success = response.Success; code = response.ErrorCode;
            }
        }
        var expectedSuccess = support != false && (!explicitEffort || support == true);
        Assert.Equal(expectedSuccess, success);
        Assert.Equal(expectedSuccess ? 1 : 0, transport.Calls);
        Assert.Equal(original, body.ToJsonString());
        if (expectedSuccess)
            Assert.Equal(explicitEffort ? "low" : "none", transport.Body!["reasoning_effort"]!.GetValue<string>());
        else
            Assert.Equal(support == false ? "PARAMETER_UNSUPPORTED" : "PARAMETER_UNVERIFIED", code);
    }

    [Theory]
    [InlineData("o3")]
    [InlineData("gpt-6.1-sol")]
    [InlineData("openai/gpt-6.1-sol")]
    [InlineData("gpt-6.2-sol")]
    [InlineData("openai/gpt-6.2-sol")]
    [InlineData("openai/o3-mini-2025-01-31")]
    [InlineData("o4-mini-2025-04-16")]
    public async Task ArenaClientDefaults_SendOneCompatibleRequestToResolvedReasoningModel(string upstreamModel)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, upstreamModel);
        // 与 Arena worker 相同的公共客户端入口和默认参数；业务 publicId 不必等于物理型号。
        var client = gateway.CreateClient(AppCallerRegistry.Desktop.Arena.BattleChat, ModelTypes.Chat,
            maxTokens: 4096, temperature: 0.2, expectedModel: "stable-reasoning");
        var output = new List<LLMStreamChunk>();
        await foreach (var chunk in client.StreamGenerateAsync("", new() { new() { Role = "user", Content = "合成验收" } }))
            output.Add(chunk);

        Assert.Equal(1, transport.Calls);
        Assert.Contains(output, x => x.Content == "合成结果");
        Assert.Equal(upstreamModel, transport.Body!["model"]!.GetValue<string>());
        AssertWire(transport.Body, 1024);
    }

    [Theory]
    [InlineData("o1")]
    [InlineData("o1-mini-2024-09-12")]
    [InlineData("o1-preview")]
    [InlineData("o3-mini-2025-01-31")]
    public void HistoricalReasoning_OnlyNormalizesBudgetAndSampling_NotRolesOrStreaming(string model)
    {
        var body = Request().RequestBody!.DeepClone().AsObject();
        body["stream"] = false;
        var messages = body["messages"]!.ToJsonString();
        var stop = body["stop"]!.ToJsonString();
        var compatibility = typeof(LlmGateway).GetMethod("ApplyOpenAiChatCompletionsCompatibility", BindingFlags.NonPublic | BindingFlags.Static)!;
        compatibility.Invoke(null, new object?[] { body, new ModelResolutionResult
            { Success = true, ActualModel = model, Protocol = "openai" }, null });
        Assert.Equal(128, body["max_completion_tokens"]!.GetValue<int>());
        Assert.False(body.ContainsKey("temperature"));
        Assert.False(body.ContainsKey("top_p"));
        Assert.False(body.ContainsKey("max_tokens"));
        Assert.Equal(messages, body["messages"]!.ToJsonString());
        Assert.Equal(stop, body["stop"]!.ToJsonString());
        Assert.False(body["stream"]!.GetValue<bool>());
    }

    [Theory]
    [InlineData("https://api.openai.com/v1", "gpt-6.3-astra", true)]
    [InlineData("https://api.openai.com/v1", "different-model", false)]
    [InlineData("https://api.openai.com.invalid/v1", "gpt-6.3-astra", false)]
    [InlineData("https://other.example/v1", "gpt-6.3-astra", false)]
    [InlineData("http://api.openai.com/v1", "gpt-6.3-astra", false)]
    [InlineData(null, "gpt-6.3-astra", false)]
    public void NativeProject_OnlyPermitsDesignatedUpstreamIncludingRetries(string? url, string model, bool allowed)
    {
        const string required = "gpt-6.3-astra";
        var other = new ModelResolutionResult { Success = true, ActualModel = required, ApiUrl = "https://other.example/v1" };
        var route = new ModelResolutionResult { Success = true, ActualModel = model, ApiUrl = url, RetryCandidates = [other] };
        const string caller = AppCallerRegistry.InfraAgent.NativeProject.Chat;
        Assert.Same(route, ModelResolver.RestrictNativeProjectUpstream(route, caller, null));
        Assert.Same(route, ModelResolver.RestrictNativeProjectUpstream(route, AppCallerRegistry.Desktop.Arena.BattleChat, required));
        Assert.Single(route.RetryCandidates);
        var result = ModelResolver.RestrictNativeProjectUpstream(route, caller, required);
        Assert.Equal(allowed, result.Success);
        Assert.Empty(result.RetryCandidates ?? []);
        if (!allowed) Assert.Equal(GatewayRouteFailure.RouteConfigIncompatible, result.FailureCode);
    }

    [Theory]
    [InlineData("gpt-6.3-astra", 4096, 1024)]
    [InlineData("openai/gpt-6.3-astra", 192, 192)]
    public async Task ProjectMessages_AstraNormalizesBudgetWithoutLosingTools(string model, int requested, int allowed)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, model);
        var native = JsonNode.Parse("""
            {"system":[{"type":"text","text":"保持其余内容","cache_control":{"type":"ephemeral"}}],
             "messages":[{"role":"user","content":"改一处标题"}],"stream":true,
             "tools":[{"name":"Edit","input_schema":{"type":"object","properties":{}}}]}
            """)!.AsObject();
        native["max_tokens"] = requested;
        var convert = typeof(GatewayHttpEndpoints).GetMethod("ConvertClaudeMessagesToOpenAiBody", BindingFlags.NonPublic | BindingFlags.Static)!;
        var body = (JsonObject)convert.Invoke(null, new object[] { native })!;
        var request = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.InfraAgent.NativeProject.Chat, ModelType = ModelTypes.Chat,
            Stream = true, RequestBody = body, ExpectedModel = "project-model"
        };
        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
        Assert.Equal(1, transport.Calls);
        AssertWire(transport.Body!, allowed);
        Assert.Equal(model, transport.Body!["model"]!.GetValue<string>());
        var system = transport.Body["messages"]![0]!["content"]![0]!.AsObject();
        Assert.Equal("保持其余内容", system["text"]!.GetValue<string>());
        Assert.False(system.ContainsKey("cache_control"));
        Assert.Equal("Edit", transport.Body["tools"]![0]!["function"]!["name"]!.GetValue<string>());
        Assert.Equal(requested, body["max_tokens"]!.GetValue<int>());
        Assert.DoesNotContain(chunks, c => c.Type == GatewayChunkType.Error);
        Assert.Contains(chunks, c => c.Content == "合成结果");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BothServingBudgetLayers_PreserveSmallestCapBeforeFinalWire(bool stream)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, "o3");
        var original = Request();
        var before = original.RequestBody!.ToJsonString();
        // 这两个生产 helper 在模型解析前执行，使用中间 max_tokens 不得改变最终 wire 或放大额度。
        var endpointCap = typeof(GatewayHttpEndpoints).GetMethod("ApplyTaskBudgetOutputCap", BindingFlags.NonPublic | BindingFlags.Static)!;
        var taskCap = typeof(TaskBudgetGateway).GetMethod("Cap", BindingFlags.NonPublic | BindingFlags.Static)!;
        var capped = (GatewayRequest)endpointCap.Invoke(null, new object[] { original, 256 })!;
        capped = (GatewayRequest)taskCap.Invoke(null, new object[] { capped, 192 })!;
        if (stream)
        {
            var chunks = new List<GatewayStreamChunk>();
            await foreach (var chunk in gateway.StreamAsync(capped)) chunks.Add(chunk);
            Assert.DoesNotContain(chunks, x => x.Type == GatewayChunkType.Error);
            Assert.Contains(chunks, x => x.Type == GatewayChunkType.Text && x.Content == "合成结果");
        }
        else
        {
            var response = await gateway.SendAsync(capped);
            Assert.True(response.Success, response.ErrorMessage);
            Assert.Equal("合成结果", response.Content);
        }
        Assert.Equal(1, transport.Calls);
        AssertWire(transport.Body!, 128);
        Assert.Equal(before, original.RequestBody.ToJsonString());
    }

    [Theory]
    [InlineData("gpt-6.3-astra", 4800, 1024)]
    [InlineData("openai/gpt-6.3-astra", 192, 192)]
    public async Task QuickCreationBrief_AstraUsesCompletionBudgetAtFinalWire(string model, int requested, int allowed)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, model);
        var body = new JsonObject
        {
            ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "确认创作要求" }),
            ["max_tokens"] = requested
        };
        var request = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.Admin.WebHosting.QuickCreationBrief, ModelType = ModelTypes.Chat,
            Stream = true, RequestBody = body
        };
        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
        Assert.DoesNotContain(chunks, c => c.Type == GatewayChunkType.Error);
        Assert.Contains(chunks, c => c.Content == "合成结果");
        Assert.Equal(1, transport.Calls);
        AssertWire(transport.Body!, allowed);
        Assert.Equal(requested, body["max_tokens"]!.GetValue<int>());
    }

    [Theory]
    [InlineData(AppCallerRegistry.Admin.WebHosting.Ask, 0.2, true)]
    [InlineData(AppCallerRegistry.AiToolbox.Orchestration.Chat, 0.7, true)]
    [InlineData(AppCallerRegistry.AiToolbox.Orchestration.Chat, 0.0, false)]
    [InlineData(AppCallerRegistry.Admin.WebHosting.QuickCreationBrief, 0.2, false)]
    public async Task Astra_ChatUsesDefaultTemperatureAtFinalWire(string caller, double temperature, bool streaming)
    {
        var transport = new StrictReasoningUpstream();
        var gateway = Gateway(transport, "gpt-6.3-astra");
        var body = new JsonObject
        {
            ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "检查响应" }),
            ["temperature"] = temperature, ["max_tokens"] = 64
        };
        var request = new GatewayRequest { AppCallerCode = caller, ModelType = ModelTypes.Chat, RequestBody = body, Stream = streaming };
        if (streaming)
        {
            var chunks = new List<GatewayStreamChunk>();
            await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
            Assert.DoesNotContain(chunks, chunk => chunk.Type == GatewayChunkType.Error);
            Assert.Contains(chunks, chunk => chunk.Content == "合成结果");
        }
        else
        {
            var response = await gateway.SendAsync(request);
            Assert.True(response.Success, response.ErrorMessage);
        }
        Assert.Equal(1, transport.Calls);
        AssertWire(transport.Body!, 64);
        Assert.Equal("gpt-6.3-astra", transport.Body!["model"]!.GetValue<string>());
        Assert.Equal(temperature, body["temperature"]!.GetValue<double>());
    }

    [Theory]
    [InlineData(0.7)]
    [InlineData(0)]
    [InlineData(-0.1)]
    [InlineData(1)]
    public async Task Astra_ChatStrictOnlyAcceptsDefaultTemperature(double temperature)
    {
        var transport = new StrictReasoningUpstream();
        var body = new JsonObject { ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "检查响应" }), ["temperature"] = temperature };
        var response = await Gateway(transport, "gpt-6.3-astra").SendAsync(new GatewayRequest {
            AppCallerCode = AppCallerRegistry.AiToolbox.Orchestration.Chat, ModelType = ModelTypes.Chat,
            Context = new GatewayRequestContext { ParameterPolicy = "strict-require" }, RequestBody = body });
        if (temperature == 1)
        {
            Assert.True(response.Success, response.ErrorMessage);
            Assert.Equal(1, transport.Calls);
            Assert.Equal(1d, transport.Body!["temperature"]!.GetValue<double>());
            return;
        }
        Assert.Equal("PARAMETER_UNSUPPORTED", response.ErrorCode);
        Assert.Equal(0, transport.Calls);
    }

    [Fact]
    public async Task StrictExplicitUnsupportedParameter_IsRejectedBeforeSend_EvenIfMetadataClaimsSupport()
    {
        var transport = new StrictReasoningUpstream();
        var request = Request(strict: true);
        var response = await Gateway(transport, "o3").SendAsync(request);
        Assert.False(response.Success);
        Assert.Equal("PARAMETER_UNSUPPORTED", response.ErrorCode);
        Assert.Equal(0, transport.Calls);
        Assert.Equal(0.2, request.RequestBody!["temperature"]!.GetValue<double>());
    }

    [Theory]
    [InlineData(false, "gpt-6.1-sol")]
    [InlineData(true, "gpt-6.1-sol")]
    [InlineData(false, "gpt-6.2-sol")]
    [InlineData(true, "gpt-6.2-sol")]
    public async Task Sol_RawAndOrdinaryChatNormalizeWithoutInjectingNone(bool raw, string model)
    {
        var transport = new StrictReasoningUpstream(); var gateway = Gateway(transport, model);
        var body = JsonNode.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"验收\"}],\"max_tokens\":64,\"temperature\":0.2,\"top_p\":0.8,\"logprobs\":true,\"top_logprobs\":2}")!.AsObject();
        var original = body.ToJsonString();
        if (raw)
        {
            var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
            { AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat, ModelType = ModelTypes.Chat,
                HttpMethod = "POST", EndpointPath = "/v1/chat/completions", RequestBody = body },
                new GatewayModelResolution { Success = true, ActualModel = model, ActualPlatformId = "synthetic-platform",
                    ApiUrl = "https://api.openai.com/v1", ApiKey = "synthetic", PlatformType = "openai", Protocol = "openai", MaxTokens = 1024 });
            Assert.True(response.Success, response.ErrorMessage);
        }
        else
        {
            var response = await gateway.SendAsync(new GatewayRequest { AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat,
                ModelType = ModelTypes.Chat, ExpectedModel = "stable-reasoning", RequestBody = body });
            Assert.True(response.Success, response.ErrorMessage);
        }
        Assert.Equal(1, transport.Calls); AssertWire(transport.Body!, 64);
        Assert.False(transport.Body!.ContainsKey("top_p")); Assert.False(transport.Body.ContainsKey("logprobs"));
        Assert.False(transport.Body.ContainsKey("top_logprobs"));
        if (!raw) Assert.Equal(original, body.ToJsonString());
    }

    [Theory]
    [InlineData("temperature", true)]
    [InlineData("top_p", true)]
    [InlineData("logprobs", true)]
    [InlineData("top_logprobs", true)]
    [InlineData("reasoning_effort", true)]
    [InlineData("reasoning_effort", false)]
    public async Task Gpt61Sol_ExplicitUnsupportedIntentIsRejectedWithoutProviderCall(string parameter, bool strict)
    {
        var transport = new StrictReasoningUpstream();
        var body = JsonNode.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"验收\"}],\"max_tokens\":64}")!.AsObject();
        body[parameter] = parameter == "reasoning_effort" ? JsonValue.Create("none") : parameter == "logprobs" ? JsonValue.Create(true) : JsonValue.Create(0.2);
        var response = await Gateway(transport, "gpt-6.1-sol").SendAsync(new GatewayRequest
        { AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat, ModelType = ModelTypes.Chat,
            Context = new GatewayRequestContext { ParameterPolicy = strict ? "strict-require" : null }, RequestBody = body });
        Assert.False(response.Success); Assert.Equal("PARAMETER_UNSUPPORTED", response.ErrorCode); Assert.Equal(0, transport.Calls);
    }

    [Theory]
    [InlineData(false, "gpt-6.1-sol", "GPT61_TOOLS_REQUIRE_RESPONSES")]
    [InlineData(true, "gpt-6.1-sol", "GPT61_TOOLS_REQUIRE_RESPONSES")]
    [InlineData(false, "gpt-6.2-sol", "GPT62_TOOLS_REQUIRE_RESPONSES")]
    [InlineData(true, "gpt-6.2-sol", "GPT62_TOOLS_REQUIRE_RESPONSES")]
    public async Task Sol_ChatToolsRequireResponsesEvenWhenCapabilityMetadataClaimsSupport(bool raw, string model, string errorCode)
    {
        var transport = new StrictReasoningUpstream(); var gateway = Gateway(transport, model);
        var body = JsonNode.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"验收\"}],\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"test\"}}]}")!.AsObject();
        if (raw)
        {
            var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
            { AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat, ModelType = ModelTypes.Chat,
                HttpMethod = "POST", EndpointPath = "/v1/chat/completions", RequestBody = body },
                new GatewayModelResolution { Success = true, ActualModel = model, ActualPlatformId = "synthetic-platform",
                    ApiUrl = "https://api.openai.com/v1", ApiKey = "synthetic", PlatformType = "openai", Protocol = "openai", SupportsFunctionCalling = true });
            Assert.False(response.Success); Assert.Equal(errorCode, response.ErrorCode);
        }
        else
        {
            var response = await gateway.SendAsync(new GatewayRequest { AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat,
                ModelType = ModelTypes.Chat, RequestBody = body });
            Assert.False(response.Success); Assert.Equal(errorCode, response.ErrorCode);
        }
        Assert.Equal(0, transport.Calls);
    }

    private static GatewayRequest Request(bool strict = false) => new()
    {
        AppCallerCode = AppCallerRegistry.Desktop.Arena.BattleChat,
        ModelType = ModelTypes.Chat,
        ExpectedModel = "stable-reasoning",
        Context = new GatewayRequestContext { ParameterPolicy = strict ? "strict-require" : null },
        RequestBody = new JsonObject
        {
            ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = "合成验收" }),
            ["max_tokens"] = 4096, ["max_completion_tokens"] = 512, ["max_output_tokens"] = 128,
            ["temperature"] = 0.2, ["top_p"] = 0.8, ["presence_penalty"] = 0.1,
            ["frequency_penalty"] = 0.1, ["logprobs"] = true, ["top_logprobs"] = 2,
            ["logit_bias"] = new JsonObject { ["1"] = 1 }, ["stop"] = new JsonArray("结束")
        }
    };

    private static LlmGateway Gateway(StrictReasoningUpstream transport, string model, Dictionary<string, bool>? capabilities = null)
    {
        var resolver = new Mock<IModelResolver>();
        resolver.Setup(r => r.ResolveAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string?>(),
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ModelResolutionResult
            {
                Success = true, ActualModel = model, ActualPlatformId = "synthetic-platform",
                PlatformType = "openai", Protocol = "openai", ResolutionType = "Pinned",
                ApiUrl = "https://api.openai.com/v1", ApiKey = "synthetic", MaxTokens = 1024,
                SupportsFunctionCalling = true,
                ParameterCapabilities = capabilities ?? new() { ["temperature"] = true, ["top_p"] = true, ["logprobs"] = true, ["top_logprobs"] = true, ["reasoning_effort"] = true }
            });
        return new LlmGateway(resolver.Object, transport, NullLogger<LlmGateway>.Instance);
    }

    private static void AssertWire(JsonObject body, int expectedCap)
    {
        Assert.Equal(expectedCap, body["max_completion_tokens"]!.GetValue<int>());
        Assert.False(body.ContainsKey("max_tokens"));
        Assert.False(body.ContainsKey("max_output_tokens"));
        Assert.False(body.ContainsKey("temperature"));
        Assert.False(body.ContainsKey("reasoning_effort"));
    }

    private sealed class StrictReasoningUpstream : HttpMessageHandler, IHttpClientFactory
    {
        public int Calls;
        public JsonObject? Body;
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            Body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct))!.AsObject();
            var forbidden = new[] { "max_tokens", "max_output_tokens", "temperature", "top_p", "presence_penalty",
                "frequency_penalty", "logprobs", "top_logprobs", "logit_bias", "stop" };
            var defaultAstraTemperature = Body["model"]?.GetValue<string>() == "gpt-6.3-astra"
                && Body["temperature"]?.GetValue<double>() == 1;
            if (forbidden.Any(key => Body.ContainsKey(key) && !(key == "temperature" && defaultAstraTemperature)))
                return new HttpResponseMessage(HttpStatusCode.BadRequest)
                { Content = new StringContent("{\"error\":{\"message\":\"Unsupported parameter\"}}") };
            var streaming = Body["stream"]?.GetValue<bool>() == true;
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = streaming
                    ? new StringContent("data: {\"choices\":[{\"delta\":{\"content\":\"合成结果\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n", Encoding.UTF8, "text/event-stream")
                    : new StringContent("{\"choices\":[{\"message\":{\"content\":\"合成结果\"}}]}")
            };
        }
    }
}
