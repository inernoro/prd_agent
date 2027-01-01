using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using PrdAgent.Core.Interfaces;
using CoreGateway = PrdAgent.Core.Interfaces.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.Infrastructure.LlmGateway.Adapters;
using Xunit;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Api.Tests.Services;

/// <summary>
/// LLM Gateway 单元测试
/// 验证 Gateway 模式的核心功能：
/// 1. CreateClient 方法返回有效的 ILLMClient
/// 2. GatewayLLMClient 正确委托到 Gateway
/// 3. 三级模型调度逻辑正确触发
/// </summary>
// 结束帧后的 500 ms 用量窗口与调用方 1 秒超时共用线程池。沿用真实网关时序集合，
// 避免其他集合占满线程后两个计时器一起到期。保留心跳、取消和耗时断言。
[Collection(nameof(PrdAgent.Api.Tests.Gateway.GatewayRecoveryTiming))]
public class LlmGatewayTests
{
    [Theory]
    [InlineData(false, "reasoning_effort")]
    [InlineData(true, "reasoning_effort")]
    [InlineData(false, "reasoning")]
    [InlineData(true, "reasoning")]
    public async Task StrictReasoning_UnsupportedClaudeAdapterFailsBeforePhysicalSend(bool stream, string parameter)
    {
        var http = new SequenceHttpClientFactory((200, "{\"content\":[{\"type\":\"text\",\"text\":\"synthetic\"}]}"));
        var resolver = new Moq.Mock<IModelResolver>();
        resolver.Setup(x => x.ResolveAsync(Moq.It.IsAny<string>(), Moq.It.IsAny<string>(), Moq.It.IsAny<string?>(),
                Moq.It.IsAny<string?>(), Moq.It.IsAny<string?>(), Moq.It.IsAny<CancellationToken>()))
            .Returns(Task.FromResult(new ModelResolutionResult
            {
                Success = true, ActualModel = "synthetic", ActualPlatformId = "synthetic-platform",
                ActualPlatformName = "Synthetic", PlatformType = "openai", Protocol = "claude-compatible",
                ApiUrl = "https://upstream.invalid", ApiKey = "synthetic", ResolutionType = "PinnedModel",
                SupportsThinking = true, ParameterCapabilities = new Dictionary<string, bool> { [parameter] = true },
            }));
        var gateway = new LlmGateway(resolver.Object, http, new TestLogger<LlmGateway>());
        var body = new JsonObject { ["messages"] = new JsonArray() };
        body[parameter] = parameter == "reasoning" ? new JsonObject { ["effort"] = "low" } : JsonValue.Create("low");
        var request = new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.Admin.Lab.Chat, ModelType = ModelTypes.Chat,
            IncludeThinking = true, RequestBody = body,
            Context = new GatewayRequestContext { ParameterPolicy = "strict-require" },
        };
        if (stream)
        {
            var chunks = new List<GatewayStreamChunk>();
            await foreach (var chunk in gateway.StreamAsync(request)) chunks.Add(chunk);
            Assert.Contains(chunks, x => x.Type == GatewayChunkType.Error
                && x.Error == $"当前模型协议尚不能保留请求参数 {parameter}，请调整参数或选择兼容协议");
        }
        else
        {
            var response = await gateway.SendAsync(request);
            Assert.False(response.Success);
            Assert.Equal("PARAMETER_PROTOCOL_UNSUPPORTED", response.ErrorCode);
        }
        Assert.Empty(http.RequestBodies);
    }

    [Theory]
    [InlineData("temperature")]
    [InlineData("top_p")]
    [InlineData("reasoning_effort")]
    [InlineData("reasoning")]
    [InlineData("stop")]
    [InlineData("temperature", false)]
    [InlineData("top_p", false)]
    [InlineData("reasoning_effort", false)]
    [InlineData("temperature", true)]
    [InlineData("top_p", true)]
    [InlineData("reasoning_effort", true)]
    public async Task FrozenSampling_StrictChecksAllRequestedParameters(string parameter, bool? capability = null)
    {
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"synthetic\"}}]}"));
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>());
        var resolution = new GatewayModelResolution
        {
            Success = true, ActualModel = "capability-model", ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform", PlatformType = "openai", Protocol = "openai",
            ApiUrl = "https://api.example.com", ApiKey = "test", ResolutionType = "DirectModel",
            ParameterCapabilities = new Dictionary<string, bool> { ["n"] = true },
        };
        if (capability.HasValue) resolution.ParameterCapabilities[parameter] = capability.Value;
        var body = new JsonObject { ["messages"] = new JsonArray(), ["n"] = 1 };
        body[parameter] = parameter is "temperature" or "top_p" ? JsonValue.Create(0.4)
            : parameter == "reasoning" ? new JsonObject { ["effort"] = "low" } : JsonValue.Create("low");
        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat", ModelType = "chat", EndpointPath = "/v1/chat/completions",
            RequestBody = body, Context = new GatewayRequestContext { ParameterPolicy = "strict-require" },
        }, resolution);
        if (capability == true)
        {
            Assert.True(response.Success);
            var sent = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
            Assert.Equal(body[parameter]!.ToJsonString(), sent[parameter]!.ToJsonString());
        }
        else
        {
            Assert.False(response.Success);
            Assert.Equal(capability == false ? "PARAMETER_UNSUPPORTED" : "PARAMETER_UNVERIFIED", response.ErrorCode);
            Assert.Empty(http.RequestBodies);
        }
    }

    #region CreateClient Tests

    [Fact]
    public void CreateClient_ShouldReturnValidILLMClient()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(AppCallerRegistry.Admin.Lab.Chat, "chat");

        // Assert
        Assert.NotNull(client);
        Assert.IsAssignableFrom<ILLMClient>(client);
    }

    [Fact]
    public void CreateClient_WithCustomParameters_ShouldPreserveValues()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(
            AppCallerRegistry.Admin.Lab.Chat,
            "chat",
            maxTokens: 8192,
            temperature: 0.7);

        // Assert
        Assert.NotNull(client);
        var gatewayClient = Assert.IsType<GatewayLLMClient>(client);
        Assert.Equal(AppCallerRegistry.Admin.Lab.Chat, gatewayClient.AppCallerCode);
        Assert.Equal("chat", gatewayClient.ModelType);
        Assert.Equal(8192, gatewayClient.MaxTokens);
        Assert.Equal(0.7, gatewayClient.Temperature, precision: 2);
    }

    [Fact]
    public void CreateClient_ShouldSetDefaultValues()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(AppCallerRegistry.Admin.Lab.Chat, "chat");

        // Assert
        var gatewayClient = Assert.IsType<GatewayLLMClient>(client);
        Assert.Equal(4096, gatewayClient.MaxTokens);
        Assert.Equal(0.2, gatewayClient.Temperature, precision: 2);
        Assert.True(gatewayClient.EnablePromptCache);
    }

    #endregion

    #region Interface Registration Tests

    [Fact]
    public void LlmGateway_ShouldImplementBothInterfaces()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Assert
        Assert.IsAssignableFrom<CoreGateway.ILlmGateway>(gateway);
        Assert.IsAssignableFrom<ILlmGateway>(gateway);
    }

    [Fact]
    public void LlmGateway_BothInterfaces_ShouldBeSameInstance()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var coreGateway = (CoreGateway.ILlmGateway)gateway;
        var infraGateway = (ILlmGateway)gateway;

        // Assert - 应该是同一个实例
        Assert.Same(coreGateway, infraGateway);
    }

    #endregion

    #region AppCallerCode Format Tests

    [Theory]
    [InlineData("prd-agent-desktop.chat.sendmessage::chat", true)]
    [InlineData("visual-agent.image.text2img::generation", true)]
    [InlineData("open-platform-agent.proxy::chat", true)]
    [InlineData("", false)]
    public void CreateClient_ShouldAcceptVariousAppCallerCodeFormats(string appCallerCode, bool shouldSucceed)
    {
        // Arrange
        var gateway = CreateTestGateway();
        // 从 appCallerCode 中提取 modelType（:: 后的部分）
        var modelType = "chat";
        if (!string.IsNullOrEmpty(appCallerCode) && appCallerCode.Contains("::"))
        {
            modelType = appCallerCode.Split("::").Last();
        }

        // Act & Assert
        if (shouldSucceed)
        {
            var client = gateway.CreateClient(appCallerCode, modelType);
            Assert.NotNull(client);
        }
        else
        {
            Assert.Throws<InvalidOperationException>(() => gateway.CreateClient(appCallerCode, modelType));
        }
    }

    [Theory]
    [InlineData("chat", "prd-agent-web.lab::chat")]
    [InlineData("vision", "prd-agent-web.lab::vision")]
    [InlineData("generation", "prd-agent-web.lab::generation")]
    [InlineData("intent", "visual-agent.image-gen.plan::intent")]
    public void CreateClient_ShouldAcceptAllModelTypes(string modelType, string appCallerCode)
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(appCallerCode, modelType);

        // Assert
        Assert.NotNull(client);
        var gatewayClient = Assert.IsType<GatewayLLMClient>(client);
        Assert.Equal(modelType, gatewayClient.ModelType);
    }

    #endregion

    #region GatewayLLMClient Properties Tests

    [Fact]
    public void GatewayLLMClient_ShouldExposeAppCallerCode()
    {
        // Arrange
        var gateway = CreateTestGateway();
        var expectedCode = AppCallerRegistry.Desktop.Chat.SendMessageChat;

        // Act
        var client = gateway.CreateClient(expectedCode, "chat");
        var gatewayClient = (GatewayLLMClient)client;

        // Assert
        Assert.Equal(expectedCode, gatewayClient.AppCallerCode);
    }

    [Fact]
    public void GatewayLLMClient_ShouldExposeModelType()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(AppCallerRegistry.VisualAgent.Image.Vision, "vision");
        var gatewayClient = (GatewayLLMClient)client;

        // Assert
        Assert.Equal("vision", gatewayClient.ModelType);
    }

    #endregion

    #region Model Type Constants Tests

    [Fact]
    public void ModelTypes_ShouldDefineAllStandardTypes()
    {
        // Assert
        Assert.Equal("chat", ModelTypes.Chat);
        Assert.Equal("vision", ModelTypes.Vision);
        Assert.Equal("generation", ModelTypes.ImageGen);
        Assert.Equal("intent", ModelTypes.Intent);
    }

    #endregion

    #region Thinking Isolation Tests

    /// <summary>
    /// 验证 IncludeThinking 默认为 false（思考内容默认不透传）
    /// 验证点 1/8：Gateway 默认行为
    /// </summary>
    [Fact]
    public void CreateClient_DefaultIncludeThinking_ShouldBeFalse()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(AppCallerRegistry.Admin.Lab.Chat, "chat");
        var gatewayClient = Assert.IsType<GatewayLLMClient>(client);

        // Assert - 默认不包含思考
        Assert.False(gatewayClient.IncludeThinking);
    }

    /// <summary>
    /// 验证 CreateClient 传递 includeThinking=true 时正确保留
    /// 验证点 2/8：Chat 模型显式启用思考
    /// </summary>
    [Fact]
    public void CreateClient_WithIncludeThinkingTrue_ShouldPreserveValue()
    {
        // Arrange
        var gateway = CreateTestGateway();

        // Act
        var client = gateway.CreateClient(
            AppCallerRegistry.Desktop.Chat.SendMessageChat,
            "chat",
            includeThinking: true);
        var gatewayClient = Assert.IsType<GatewayLLMClient>(client);

        // Assert - 显式启用思考
        Assert.True(gatewayClient.IncludeThinking);
    }

    /// <summary>
    /// 验证 IsThinkingEffective：IncludeThinking=false → 始终不透传
    /// 验证点 3/8：默认行为（所有 ModelType）
    /// </summary>
    [Theory]
    [InlineData("chat")]
    [InlineData("intent")]
    [InlineData("vision")]
    [InlineData("generation")]
    [InlineData("embedding")]
    [InlineData("rerank")]
    public void IsThinkingEffective_WhenIncludeThinkingFalse_ShouldAlwaysReturnFalse(string modelType)
    {
        // Act
        var result = LlmGateway.IsThinkingEffective(includeThinking: false, modelType);

        // Assert - 无论什么 ModelType，IncludeThinking=false 时始终不透传
        Assert.False(result);
    }

    /// <summary>
    /// 验证 IsThinkingEffective：Intent 模型强制禁止思考
    /// 验证点 4/8：Intent 强制隔离（核心安全保障）
    /// </summary>
    [Theory]
    [InlineData("intent")]
    [InlineData("Intent")]
    [InlineData("INTENT")]
    public void IsThinkingEffective_WhenIntentModelType_ShouldAlwaysReturnFalse_RegardlessOfIncludeThinking(string modelType)
    {
        // Act - 即使 IncludeThinking=true，Intent 也强制禁止
        var result = LlmGateway.IsThinkingEffective(includeThinking: true, modelType);

        // Assert
        Assert.False(result);
    }

    /// <summary>
    /// 验证 IsThinkingEffective：Chat 模型 + IncludeThinking=true → 允许透传
    /// 验证点 5/8：推理场景正常启用思考
    /// </summary>
    [Theory]
    [InlineData("chat")]
    [InlineData("Chat")]
    public void IsThinkingEffective_WhenChatModelWithIncludeThinking_ShouldReturnTrue(string modelType)
    {
        // Act
        var result = LlmGateway.IsThinkingEffective(includeThinking: true, modelType);

        // Assert - Chat 模型显式请求思考时允许透传
        Assert.True(result);
    }

    /// <summary>
    /// 验证 IsThinkingEffective：Vision/Generation 等模型 + IncludeThinking=true → 允许透传
    /// 验证点 6/8：非 Intent 模型类型在显式请求时均允许思考
    /// </summary>
    [Theory]
    [InlineData("vision")]
    [InlineData("generation")]
    [InlineData("embedding")]
    [InlineData("code")]
    [InlineData("long-context")]
    public void IsThinkingEffective_WhenNonIntentModelWithIncludeThinking_ShouldReturnTrue(string modelType)
    {
        // Act
        var result = LlmGateway.IsThinkingEffective(includeThinking: true, modelType);

        // Assert - 所有非 Intent 模型在 IncludeThinking=true 时均允许
        Assert.True(result);
    }

    /// <summary>
    /// 验证所有 Intent 类型的 AppCallerCode 注册都使用 Intent ModelType
    /// 验证点 7/8：确保 AppCallerRegistry 中所有 intent 调用者都被 Gateway 保护
    /// </summary>
    [Theory]
    [InlineData(AppCallerRegistry.Desktop.GroupName.SuggestIntent)]
    [InlineData(AppCallerRegistry.VisualAgent.Workspace.Title)]
    [InlineData(AppCallerRegistry.VisualAgent.ImageGen.Plan)]
    [InlineData(AppCallerRegistry.AiToolbox.Orchestration.Intent)]
    public void AllIntentAppCallerCodes_ShouldEndWithIntentSuffix(string appCallerCode)
    {
        // Assert - 所有 intent AppCallerCode 以 ::intent 结尾
        Assert.EndsWith("::intent", appCallerCode);

        // 验证 Gateway 会强制禁止这些调用者的思考输出
        var modelType = appCallerCode.Split("::").Last();
        var result = LlmGateway.IsThinkingEffective(includeThinking: true, modelType);
        Assert.False(result);
    }

    /// <summary>
    /// 验证唯一启用思考的 AppCallerCode 是 Desktop Chat
    /// 验证点 8/8：只有聊天推理场景启用思考，其他场景默认关闭
    /// </summary>
    [Fact]
    public void OnlyChatServiceShouldEnableThinking()
    {
        // 目前唯一使用 includeThinking=true 的是 ChatService
        // AppCallerCode: prd-agent-desktop.chat.sendmessage::chat
        var appCallerCode = AppCallerRegistry.Desktop.Chat.SendMessageChat;

        // 验证该 AppCallerCode 的 ModelType 是 chat（不是 intent）
        Assert.EndsWith("::chat", appCallerCode);

        // 验证 chat ModelType + includeThinking=true 时思考允许透传
        Assert.True(LlmGateway.IsThinkingEffective(includeThinking: true, "chat"));

        // 验证 intent 即使被误配也会被拦截
        Assert.False(LlmGateway.IsThinkingEffective(includeThinking: true, "intent"));
    }

    #endregion

    #region OpenAIGatewayAdapter.BuildEndpoint Tests

    [Theory]
    // 标准 OpenAI 格式（无版本后缀）
    [InlineData("https://api.openai.com", "chat", "https://api.openai.com/v1/chat/completions")]
    [InlineData("https://api.openai.com/", "chat", "https://api.openai.com/v1/chat/completions")]
    [InlineData("https://api.deepseek.com", "chat", "https://api.deepseek.com/v1/chat/completions")]
    [InlineData("https://api.openai.com", "generation", "https://api.openai.com/v1/images/generations")]
    [InlineData("https://api.openai.com", "embedding", "https://api.openai.com/v1/embeddings")]
    [InlineData("https://api.openai.com", "intent", "https://api.openai.com/v1/chat/completions")]
    // 火山引擎格式（/api/v3 后缀）
    [InlineData("https://ark.cn-beijing.volces.com/api/v3", "chat", "https://ark.cn-beijing.volces.com/api/v3/chat/completions")]
    [InlineData("https://ark.cn-beijing.volces.com/api/v3/", "chat", "https://ark.cn-beijing.volces.com/api/v3/chat/completions")]
    [InlineData("https://ark.cn-beijing.volces.com/api/v3", "intent", "https://ark.cn-beijing.volces.com/api/v3/chat/completions")]
    [InlineData("https://ark.cn-beijing.volces.com/api/v3", "generation", "https://ark.cn-beijing.volces.com/api/v3/images/generations")]
    // /v1 后缀
    [InlineData("https://api.example.com/v1", "chat", "https://api.example.com/v1/chat/completions")]
    [InlineData("https://api.example.com/v1/", "chat", "https://api.example.com/v1/chat/completions")]
    // /v2 后缀
    [InlineData("https://api.example.com/v2", "chat", "https://api.example.com/v2/chat/completions")]
    [InlineData("https://api.example.com/api/v2", "chat", "https://api.example.com/api/v2/chat/completions")]
    public void BuildEndpoint_ShouldHandleVersionSuffixCorrectly(string apiBase, string modelType, string expected)
    {
        // Arrange
        var adapter = new OpenAIGatewayAdapter();

        // Act
        var result = adapter.BuildEndpoint(apiBase, modelType);

        // Assert
        Assert.Equal(expected, result);
    }

    [Fact]
    public void BuildEndpoint_Volces_ShouldNotDuplicateVersionPath()
    {
        // 回归测试：确保火山引擎不会产生 /api/v3/v1/chat/completions
        var adapter = new OpenAIGatewayAdapter();
        var baseUrl = "https://ark.cn-beijing.volces.com/api/v3";

        var endpoint = adapter.BuildEndpoint(baseUrl, "chat");

        Assert.Equal("https://ark.cn-beijing.volces.com/api/v3/chat/completions", endpoint);
        Assert.DoesNotContain("/v1/", endpoint);
    }

    [Fact]
    public void BuildEndpoint_OpenAI_ShouldAddV1Prefix()
    {
        // 标准 OpenAI 应该添加 /v1 前缀
        var adapter = new OpenAIGatewayAdapter();
        var baseUrl = "https://api.openai.com";

        var endpoint = adapter.BuildEndpoint(baseUrl, "chat");

        Assert.Equal("https://api.openai.com/v1/chat/completions", endpoint);
        Assert.Contains("/v1/", endpoint);
    }

    #endregion

    #region Vision image_url.detail Tests

    // 守护"识图不准"根因修复：LLMAttachment 的图片必须把 detail 透传进 image_url，
    // 默认 "high"（避免上游默认 "auto" 低保真）；调用方显式传则用调用方的值。
    // BuildRequestBody 为私有，走反射调用。
    private static JsonObject InvokeBuildRequestBody(GatewayLLMClient client, List<LLMMessage> messages)
    {
        var m = typeof(GatewayLLMClient).GetMethod(
            "BuildRequestBody",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
        Assert.NotNull(m);
        return (JsonObject)m!.Invoke(client, new object[] { string.Empty, messages })!;
    }

    private static JsonObject? FindImageUrlObject(JsonObject body)
    {
        var messages = body["messages"] as JsonArray;
        if (messages == null) return null;
        foreach (var msg in messages)
        {
            if (msg is not JsonObject mo) continue;
            if (mo["content"] is not JsonArray content) continue;
            foreach (var part in content)
            {
                if (part is JsonObject po && (string?)po["type"] == "image_url")
                    return po["image_url"] as JsonObject;
            }
        }
        return null;
    }

    private static GatewayLLMClient NewVisionClient()
    {
        var gateway = CreateTestGateway();
        // 必须用「注册了 vision modelType」的 appCaller，否则 CreateClient 的
        // TryValidateAppCaller 会因 modelType 不匹配抛异常（Admin.Lab.Chat 只注册了 chat）。
        return Assert.IsType<GatewayLLMClient>(
            gateway.CreateClient(AppCallerRegistry.Admin.Lab.Vision, "vision"));
    }

    [Fact]
    public void BuildRequestBody_ImageAttachmentWithoutDetail_DefaultsToHigh()
    {
        var client = NewVisionClient();
        var messages = new List<LLMMessage>
        {
            new()
            {
                Role = "user",
                Content = "这张图里有什么？",
                Attachments = new List<LLMAttachment>
                {
                    new() { Type = "image", Url = "https://example.com/a.png" }
                }
            }
        };

        var body = InvokeBuildRequestBody(client, messages);
        var imageUrl = FindImageUrlObject(body);

        Assert.NotNull(imageUrl);
        Assert.Equal("https://example.com/a.png", (string?)imageUrl!["url"]);
        Assert.Equal("high", (string?)imageUrl!["detail"]);
    }

    [Theory]
    [InlineData("low")]
    [InlineData("auto")]
    [InlineData("high")]
    public void BuildRequestBody_ImageAttachmentWithDetail_UsesCallerValue(string detail)
    {
        var client = NewVisionClient();
        var messages = new List<LLMMessage>
        {
            new()
            {
                Role = "user",
                Content = "识别",
                Attachments = new List<LLMAttachment>
                {
                    new() { Type = "image", Url = "https://example.com/b.png", Detail = detail }
                }
            }
        };

        var body = InvokeBuildRequestBody(client, messages);
        var imageUrl = FindImageUrlObject(body);

        Assert.NotNull(imageUrl);
        Assert.Equal(detail, (string?)imageUrl!["detail"]);
    }

    #endregion

    #region Claude Protocol Passthrough Tests

    // 守护"协议归一有损"修复（F3a）：ConvertToClaudeFormat 不再「只抄 5 个字段」拍平采样参数。
    // Claude 原生兼容的 top_p / top_k 必须透传；OpenAI 的 stop 必须改名为 Claude 的 stop_sequences；
    // OpenAI 专有、Claude 会 400 的 frequency_penalty 等「不」透传（白名单而非黑名单）。
    // ConvertToClaudeFormat 为私有静态，走反射调用。
    private static JsonObject InvokeConvertToClaudeFormat(JsonObject openaiBody)
    {
        var m = typeof(ClaudeGatewayAdapter).GetMethod(
            "ConvertToClaudeFormat",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Assert.NotNull(m);
        return (JsonObject)m!.Invoke(null, new object[] { openaiBody, false })!;
    }

    private static JsonObject BaseClaudeBody() => new()
    {
        ["model"] = "claude-x",
        ["max_tokens"] = 1024,
        ["messages"] = new JsonArray { new JsonObject { ["role"] = "user", ["content"] = "hi" } }
    };

    [Fact]
    public void ConvertToClaudeFormat_TopPAndTopK_ArePassedThrough()
    {
        var body = BaseClaudeBody();
        body["top_p"] = 0.9;
        body["top_k"] = 40;

        var result = InvokeConvertToClaudeFormat(body);

        Assert.Equal(0.9, (double)result["top_p"]!);
        Assert.Equal(40, (int)result["top_k"]!);
    }

    [Fact]
    public void ConvertToClaudeFormat_StopString_BecomesStopSequencesArray()
    {
        var body = BaseClaudeBody();
        body["stop"] = "\n\n";

        var result = InvokeConvertToClaudeFormat(body);

        var seq = Assert.IsType<JsonArray>(result["stop_sequences"]);
        Assert.Single(seq);
        Assert.Equal("\n\n", (string?)seq[0]);
        Assert.Null(result["stop"]); // OpenAI 字段名不应残留
    }

    [Fact]
    public void ConvertToClaudeFormat_StopArray_IsPreservedAsStopSequences()
    {
        var body = BaseClaudeBody();
        body["stop"] = new JsonArray { "END", "STOP" };

        var result = InvokeConvertToClaudeFormat(body);

        var seq = Assert.IsType<JsonArray>(result["stop_sequences"]);
        Assert.Equal(2, seq.Count);
        Assert.Equal("END", (string?)seq[0]);
        Assert.Equal("STOP", (string?)seq[1]);
    }

    [Fact]
    public void ConvertToClaudeFormat_OpenAIOnlyParams_AreNotPassedThrough()
    {
        // frequency_penalty / presence_penalty / n / stream_options 是 OpenAI 专有，
        // Claude Messages API 会 400 → 必须被白名单挡掉。
        var body = BaseClaudeBody();
        body["frequency_penalty"] = 0.5;
        body["presence_penalty"] = 0.3;
        body["n"] = 2;
        body["stream_options"] = new JsonObject { ["include_usage"] = true };

        var result = InvokeConvertToClaudeFormat(body);

        Assert.Null(result["frequency_penalty"]);
        Assert.Null(result["presence_penalty"]);
        Assert.Null(result["n"]);
        Assert.Null(result["stream_options"]);
    }

    #endregion

    #region Function-Calling (tools/tool_calls) Protocol Tests

    // 守护"函数调用穿协议不丢"（G2/G3）：
    // - Claude 请求：OpenAI function 包裹 tools → Claude input_schema；tool_choice 映射
    // - Claude 响应：content[].type=="tool_use" → OpenAI 形状 tool_calls
    // - OpenAI 响应：choices[0].message.tool_calls 透传；流式 delta.tool_calls → ToolCall chunk

    [Fact]
    public void ConvertToClaudeFormat_Tools_ConvertsFunctionWrapToInputSchema()
    {
        var body = BaseClaudeBody();
        body["tools"] = new JsonArray
        {
            new JsonObject
            {
                ["type"] = "function",
                ["function"] = new JsonObject
                {
                    ["name"] = "get_weather",
                    ["description"] = "查天气",
                    ["parameters"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["properties"] = new JsonObject { ["city"] = new JsonObject { ["type"] = "string" } }
                    }
                }
            }
        };

        var result = InvokeConvertToClaudeFormat(body);

        var tools = Assert.IsType<JsonArray>(result["tools"]);
        Assert.Single(tools);
        var t = Assert.IsType<JsonObject>(tools[0]);
        Assert.Equal("get_weather", (string?)t["name"]);          // 扁平 name，无 function 包裹
        Assert.Equal("查天气", (string?)t["description"]);
        Assert.NotNull(t["input_schema"]);                         // parameters → input_schema
        Assert.Null(t["function"]);                                // 不残留 OpenAI 包裹
        Assert.Null(t["parameters"]);
        Assert.Equal("object", (string?)t["input_schema"]!["type"]);
    }

    [Theory]
    [InlineData("auto", "auto")]
    [InlineData("required", "any")]
    public void ConvertToClaudeFormat_ToolChoice_StringMapsToClaudeType(string openai, string claudeType)
    {
        var body = BaseClaudeBody();
        body["tools"] = new JsonArray { new JsonObject { ["type"] = "function", ["function"] = new JsonObject { ["name"] = "f" } } };
        body["tool_choice"] = openai;

        var result = InvokeConvertToClaudeFormat(body);

        var tc = Assert.IsType<JsonObject>(result["tool_choice"]);
        Assert.Equal(claudeType, (string?)tc["type"]);
    }

    [Fact]
    public void ConvertToClaudeFormat_ToolChoice_FunctionObjectMapsToTool()
    {
        var body = BaseClaudeBody();
        body["tools"] = new JsonArray { new JsonObject { ["type"] = "function", ["function"] = new JsonObject { ["name"] = "get_weather" } } };
        body["tool_choice"] = new JsonObject { ["type"] = "function", ["function"] = new JsonObject { ["name"] = "get_weather" } };

        var result = InvokeConvertToClaudeFormat(body);

        var tc = Assert.IsType<JsonObject>(result["tool_choice"]);
        Assert.Equal("tool", (string?)tc["type"]);
        Assert.Equal("get_weather", (string?)tc["name"]);
    }

    [Fact]
    public void ClaudeAdapter_ParseToolCalls_ToolUse_ToOpenAiShape()
    {
        var adapter = new ClaudeGatewayAdapter();
        var responseBody = """
        {
          "content": [
            { "type": "text", "text": "稍等" },
            { "type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": { "city": "北京" } }
          ]
        }
        """;

        var toolCalls = adapter.ParseToolCalls(responseBody);

        Assert.NotNull(toolCalls);
        Assert.Single(toolCalls!);
        var c = Assert.IsType<JsonObject>(toolCalls![0]);
        Assert.Equal("toolu_1", (string?)c["id"]);
        Assert.Equal("function", (string?)c["type"]);
        var fn = Assert.IsType<JsonObject>(c["function"]);
        Assert.Equal("get_weather", (string?)fn["name"]);
        // arguments 必须是 JSON 字符串（OpenAI 约定）；ToJsonString 会把非 ASCII 转义为 \uXXXX，
        // 故不能裸子串比对，必须解析回 JSON 再断言字段值。
        var args = (string?)fn["arguments"];
        Assert.NotNull(args);
        var parsedArgs = JsonNode.Parse(args!);
        Assert.Equal("北京", (string?)parsedArgs!["city"]);
    }

    [Fact]
    public void ClaudeAdapter_ParseToolCalls_NoToolUse_ReturnsNull()
    {
        var adapter = new ClaudeGatewayAdapter();
        var responseBody = """{ "content": [ { "type": "text", "text": "你好" } ] }""";
        Assert.Null(adapter.ParseToolCalls(responseBody));
    }

    [Fact]
    public void OpenAIAdapter_ParseToolCalls_PassesThroughMessageToolCalls()
    {
        var adapter = new OpenAIGatewayAdapter();
        var responseBody = """
        {
          "choices": [
            { "message": { "role": "assistant", "content": null,
              "tool_calls": [ { "id": "call_1", "type": "function", "function": { "name": "get_weather", "arguments": "{\"city\":\"上海\"}" } } ] } }
          ]
        }
        """;

        var toolCalls = adapter.ParseToolCalls(responseBody);

        Assert.NotNull(toolCalls);
        Assert.Single(toolCalls!);
        var c = Assert.IsType<JsonObject>(toolCalls![0]);
        Assert.Equal("call_1", (string?)c["id"]);
        Assert.Equal("get_weather", (string?)c["function"]!["name"]);
    }

    [Fact]
    public void OpenAIAdapter_ParseExtensions_PreservesChoiceLogprobs()
    {
        var adapter = new OpenAIGatewayAdapter();
        var responseBody = """
        {
          "choices": [
            {
              "message": { "role": "assistant", "content": "hi" },
              "logprobs": {
                "content": [
                  { "token": "hi", "logprob": -0.1, "top_logprobs": [ { "token": "hi", "logprob": -0.1 } ] }
                ]
              }
            }
          ]
        }
        """;

        var extensions = adapter.ParseExtensions(responseBody);

        Assert.NotNull(extensions);
        Assert.True(extensions!.ContainsKey("logprobs"));
        var logprobs = Assert.IsType<JsonObject>(extensions["logprobs"]);
        var content = Assert.IsType<JsonArray>(logprobs["content"]);
        var first = Assert.IsType<JsonObject>(content[0]);
        Assert.Equal("hi", (string?)first["token"]);
        Assert.Equal(-0.1, (double?)first["logprob"]);
    }

    [Fact]
    public async Task SendAsync_WhenVisionModelExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "vision",
            new LLMModelCapability { Type = "vision", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::vision",
            ModelType = "vision",
            RequestBody = new JsonObject()
        });

        Assert.False(response.Success);
        Assert.Equal("VISION_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenImageGenerationExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "generation",
            new LLMModelCapability { Type = "image_generation", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            RequestBody = new JsonObject { ["prompt"] = "test image" }
        });

        Assert.False(response.Success);
        Assert.Equal("IMAGE_GENERATION_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenThinkingExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "thinking", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            IncludeThinking = true,
            RequestBody = new JsonObject()
        });

        Assert.False(response.Success);
        Assert.Equal("THINKING_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStructuredOutputExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "json_schema", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["response_format"] = new JsonObject
                {
                    ["type"] = "json_schema",
                    ["json_schema"] = new JsonObject
                    {
                        ["name"] = "answer",
                        ["schema"] = new JsonObject { ["type"] = "object" }
                    }
                }
            }
        });

        Assert.False(response.Success);
        Assert.Equal("STRUCTURED_OUTPUT_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenLogprobsExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "logprobs", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["logprobs"] = true,
                ["top_logprobs"] = 3
            }
        });

        Assert.False(response.Success);
        Assert.Equal("LOGPROBS_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenParallelToolCallsExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "parallel_tool_calls", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["parallel_tool_calls"] = true
            }
        });

        Assert.False(response.Success);
        Assert.Equal("PARALLEL_TOOL_CALLS_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireToolsAndCapabilityUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["tools"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject { ["name"] = "get_weather" }
                    }
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.False(response.Success);
        Assert.Equal("FUNCTION_CALLING_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireStructuredOutputUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["response_format"] = new JsonObject
                {
                    ["type"] = "json_object"
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.False(response.Success);
        Assert.Equal("STRUCTURED_OUTPUT_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireLogprobsUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["logprobs"] = true
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.False(response.Success);
        Assert.Equal("LOGPROBS_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireParallelToolCallsUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["parallel_tool_calls"] = true
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.False(response.Success);
        Assert.Equal("PARALLEL_TOOL_CALLS_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenParameterExplicitlyUnsupported_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "parameter:seed", Source = "user", Value = false });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["seed"] = 1234
            }
        });

        Assert.False(response.Success);
        Assert.Equal("PARAMETER_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireParameterUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["seed"] = 1234
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.False(response.Success);
        Assert.Equal("PARAMETER_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireParameterConfirmed_ShouldPassParameterGate()
    {
        var gateway = CreateCapabilityGateGateway(
            "chat",
            new LLMModelCapability { Type = "parameter:seed", Source = "user", Value = true });

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["seed"] = 1234
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        });

        Assert.NotEqual("PARAMETER_UNVERIFIED", response.ErrorCode);
        Assert.NotEqual("PARAMETER_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenAutoProviderReturnsRetryableStatus_ShouldUseNextCandidate()
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-a",
                Name = "Provider A",
                PlatformType = "openai",
                ApiUrl = "https://provider-a.example.com",
                Enabled = true
            }, "sk-a")
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-b",
                Name = "Provider B",
                PlatformType = "openai",
                ApiUrl = "https://provider-b.example.com",
                Enabled = true
            }, "sk-b")
            .WithModelGroup(new ModelGroup
            {
                Id = "auto-pool",
                Name = "Auto Pool",
                Code = "auto-pool",
                ModelType = "chat",
                IsDefaultForType = true,
                Priority = 0,
                Models =
                [
                    new ModelGroupItem
                    {
                        PlatformId = "platform-a",
                        ModelId = "model-a",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    },
                    new ModelGroupItem
                    {
                        PlatformId = "platform-b",
                        ModelId = "model-b",
                        Priority = 1,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                ]
            });
        var http = new SequenceHttpClientFactory(
            (429, "{\"error\":{\"message\":\"provider a rate limited\"}}"),
            (200, "{\"choices\":[{\"message\":{\"content\":\"ok from b\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>(), logWriter);

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["model"] = "auto",
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            },
            Context = new GatewayRequestContext
            {
                ModelPolicy = "auto"
            }
        });

        Assert.True(response.Success);
        Assert.Equal("ok from b", response.Content);
        Assert.Equal("model-b", response.Resolution?.ActualModel);
        Assert.Equal(2, http.RequestBodies.Count);
        Assert.Contains("\"model\":\"model-a\"", http.RequestBodies[0]);
        Assert.Contains("\"model\":\"model-b\"", http.RequestBodies[1]);
        Assert.NotNull(logWriter.Done);
        var attempts = logWriter.Done!.ProviderAttempts!;
        Assert.Equal(2, attempts.Count(a => a.Stage == "send"));
        Assert.Equal("failed", attempts[0].Status);
        Assert.Equal(429, attempts[0].StatusCode);
        Assert.True(attempts[0].ReachedProvider);
        Assert.Equal("succeeded", attempts[1].Status);
        Assert.Equal(200, attempts[1].StatusCode);
        Assert.True(attempts[1].ReachedProvider);
    }

    [Fact]
    public async Task SendAsync_ShouldWriteIngressAndRoutePolicyContextToLogStart()
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-a",
                Name = "Provider A",
                PlatformType = "openai",
                ApiUrl = "https://provider-a.example.com",
                Enabled = true
            }, "sk-a")
            .WithModelGroup(new ModelGroup
            {
                Id = "pool-a",
                Name = "Pool A",
                Code = "pool-a",
                ModelType = "chat",
                IsDefaultForType = true,
                Priority = 0,
                Models =
                [
                    new ModelGroupItem
                    {
                        PlatformId = "platform-a",
                        ModelId = "model-a",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                ]
            });
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>(), logWriter);

        _ = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["model"] = "auto",
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            },
            Context = new GatewayRequestContext
            {
                RequestId = "req-route-context",
                SourceSystem = "external",
                IngressProtocol = "openai-compatible",
                AppCallerTitle = "External Console Demo",
                ModelPolicy = "auto",
                ModelPoolId = "pool-a",
                ParameterPolicy = "default-drop",
                DroppedParameters = new List<string> { "store" }
            }
        });

        Assert.NotNull(logWriter.Start);
        Assert.Equal("external", logWriter.Start!.SourceSystem);
        Assert.Equal("openai-compatible", logWriter.Start.IngressProtocol);
        Assert.Equal("External Console Demo", logWriter.Start.AppCallerTitle);
        Assert.Equal("auto", logWriter.Start.ModelPolicy);
        Assert.Equal("pool-a", logWriter.Start.ModelPoolId);
        Assert.Equal("default-drop", logWriter.Start.ParameterPolicy);
        Assert.NotNull(logWriter.Start.DroppedParameters);
        Assert.Single(logWriter.Start.DroppedParameters!, "store");
    }

    [Fact]
    public async Task SendAsync_AppliedPromptPolicySendsMergedPromptButLogsOnlyMetadata()
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform { Id = "platform-a", Name = "Provider A", PlatformType = "openai", ApiUrl = "https://provider-a.example.com", Enabled = true }, "sk-a")
            .WithModelGroup(new ModelGroup
            {
                Id = "pool-a", Name = "Pool A", Code = "pool-a", ModelType = "chat", IsDefaultForType = true, Priority = 0,
                Models = [new ModelGroupItem { PlatformId = "platform-a", ModelId = "model-a", Priority = 0, HealthStatus = ModelHealthStatus.Healthy }]
            });
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>(), logWriter);

        _ = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat", ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "system", ["content"] = "sensitive-policy-prefix\n\nrequest-system\n\nsensitive-policy-suffix" },
                    new JsonObject { ["role"] = "user", ["content"] = "hi" },
                },
            },
            Context = new GatewayRequestContext
            {
                TenantId = "tenant-a", PromptPolicyId = "policy-a", PromptPolicyVersion = 7,
                PromptPolicyHash = "policy-hash",
                SystemPromptText = "sensitive-policy-prefix\n\nrequest-system\n\nsensitive-policy-suffix",
            },
        });

        Assert.Contains("sensitive-policy-prefix", http.RequestBodies.Single());
        Assert.NotNull(logWriter.Start);
        Assert.DoesNotContain("sensitive-policy-prefix", logWriter.Start!.RequestBodyRedacted);
        Assert.Contains("[PROMPT_POLICY:policy-a:v7:policy-hash]", logWriter.Start.RequestBodyRedacted);
        Assert.Null(logWriter.Start.SystemPromptText);
        Assert.Equal("policy-a", logWriter.Start.PromptPolicyId);
        Assert.Equal(7, logWriter.Start.PromptPolicyVersion);
        Assert.Equal("policy-hash", logWriter.Start.PromptPolicyHash);
    }

    [Fact]
    public async Task SendAsync_PreservesOpenAiLogprobsInExtensions()
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-a",
                Name = "Provider A",
                PlatformType = "openai",
                ApiUrl = "https://provider-a.example.com",
                Enabled = true
            }, "sk-a")
            .WithModelGroup(new ModelGroup
            {
                Id = "pool-a",
                Name = "Pool A",
                Code = "pool-a",
                ModelType = "chat",
                IsDefaultForType = true,
                Priority = 0,
                Models =
                [
                    new ModelGroupItem
                    {
                        PlatformId = "platform-a",
                        ModelId = "model-a",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                ]
            });
        var http = new SequenceHttpClientFactory((200, """
        {
          "choices": [
            {
              "message": { "content": "ok" },
              "finish_reason": "stop",
              "logprobs": {
                "content": [
                  { "token": "ok", "logprob": -0.2 }
                ]
              }
            }
          ],
          "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
        }
        """));
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>(), new CapturingLogWriter());

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["model"] = "auto",
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["logprobs"] = true,
                ["top_logprobs"] = 1
            }
        });

        Assert.True(response.Success);
        Assert.NotNull(response.Extensions);
        var logprobs = Assert.IsType<JsonObject>(response.Extensions!["logprobs"]);
        var content = Assert.IsType<JsonArray>(logprobs["content"]);
        var first = Assert.IsType<JsonObject>(content[0]);
        Assert.Equal("ok", (string?)first["token"]);
    }

    [Fact]
    public async Task StreamAsync_WhenAutoProviderReturnsRetryableStatusBeforeOutput_ShouldUseNextCandidate()
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-a",
                Name = "Provider A",
                PlatformType = "openai",
                ApiUrl = "https://provider-a.example.com",
                Enabled = true
            }, "sk-a")
            .WithPlatform(new LLMPlatform
            {
                Id = "platform-b",
                Name = "Provider B",
                PlatformType = "openai",
                ApiUrl = "https://provider-b.example.com",
                Enabled = true
            }, "sk-b")
            .WithModelGroup(new ModelGroup
            {
                Id = "auto-pool",
                Name = "Auto Pool",
                Code = "auto-pool",
                ModelType = "chat",
                IsDefaultForType = true,
                Priority = 0,
                Models =
                [
                    new ModelGroupItem
                    {
                        PlatformId = "platform-a",
                        ModelId = "model-a",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    },
                    new ModelGroupItem
                    {
                        PlatformId = "platform-b",
                        ModelId = "model-b",
                        Priority = 1,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                ]
            });
        var streamBody = """
            data: {"choices":[{"delta":{"content":"ok stream b"},"finish_reason":null}]}

            data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}

            data: [DONE]

            """;
        var http = new SequenceHttpClientFactory(
            (429, "{\"error\":{\"message\":\"provider a rate limited\"}}"),
            (200, streamBody));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>(), logWriter);

        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["model"] = "auto",
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            },
            Context = new GatewayRequestContext
            {
                ModelPolicy = "auto"
            }
        }))
        {
            chunks.Add(chunk);
        }

        Assert.Contains(chunks, c => c.Type == GatewayChunkType.Start && c.Resolution?.ActualModel == "model-b");
        Assert.Contains(chunks, c => c.Type == GatewayChunkType.Text && c.Content == "ok stream b");
        Assert.Contains(chunks, c => c.Type == GatewayChunkType.Done);
        Assert.Equal(2, http.RequestBodies.Count);
        Assert.Contains("\"model\":\"model-a\"", http.RequestBodies[0]);
        Assert.Contains("\"model\":\"model-b\"", http.RequestBodies[1]);
        Assert.NotNull(logWriter.Done);
        Assert.Equal("Provider B", logWriter.Done!.Provider);
        Assert.Equal("model-b", logWriter.Done.Model);
        var attempts = logWriter.Done.ProviderAttempts!;
        Assert.Equal(2, attempts.Count(a => a.Stage == "send"));
        Assert.Equal("failed", attempts[0].Status);
        Assert.Equal(429, attempts[0].StatusCode);
        Assert.True(attempts[0].ReachedProvider);
        Assert.Equal("succeeded", attempts[1].Status);
        Assert.Equal(200, attempts[1].StatusCode);
        Assert.True(attempts[1].ReachedProvider);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StreamAsync_WhenConsumerStopsAtDone_ShouldAlreadyHaveTerminalCostEvidence(bool withUsage)
    {
        var usage = withUsage ? ",\"usage\":{\"prompt_tokens\":11,\"completion_tokens\":7,\"total_tokens\":18}" : "";
        var upstream = "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":null}]}\n\n"
            + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]" + usage + "}\n\n"
            + "data: [DONE]\n\n";
        var resolver = new Moq.Mock<IModelResolver>();
        resolver.Setup(x => x.ResolveAsync(Moq.It.IsAny<string>(), Moq.It.IsAny<string>(), Moq.It.IsAny<string?>(),
                Moq.It.IsAny<string?>(), Moq.It.IsAny<string?>(), Moq.It.IsAny<CancellationToken>()))
            .Returns(Task.FromResult(new ModelResolutionResult
            {
                Success = true, ActualModel = "synthetic-priced-model", ActualPlatformId = "synthetic-platform",
                ActualPlatformName = "Synthetic", PlatformType = "openai", Protocol = "openai",
                ApiUrl = "https://upstream.invalid", ApiKey = "synthetic", ResolutionType = "PinnedModel",
                InputPricePerMillion = 1m, OutputPricePerMillion = 2m, PriceCurrency = "USD",
            }));
        var writer = new CapturingLogWriter();
        var gateway = new LlmGateway(resolver.Object, new SequenceHttpClientFactory((200, upstream)),
            new TestLogger<LlmGateway>(), writer);
        var sawDone = false;

        // Responses/Claude compatibility handlers return as soon as Done arrives.
        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.Admin.Lab.Chat, ModelType = ModelTypes.Chat,
            RequestBody = new JsonObject { ["messages"] = new JsonArray() },
        }))
        {
            if (chunk.Type != GatewayChunkType.Done) continue;
            sawDone = true;
            Assert.NotNull(writer.Done);
            break;
        }

        Assert.True(sawDone);
        Assert.Equal(1, writer.DoneCount);
        Assert.Null(writer.Error);
        Assert.Equal("succeeded", writer.Done!.Status);
        Assert.Equal("OK", writer.Done.AnswerText);
        Assert.Equal("stop", writer.Done.FinishReason);
        Assert.Equal(withUsage ? 11 : null, writer.Done.InputTokens);
        Assert.Equal(withUsage ? 7 : null, writer.Done.OutputTokens);
        Assert.Equal(withUsage ? "priced" : "no_usage", writer.Done.CostStatus);
        Assert.Equal(withUsage ? 0.000025m : null, writer.Done.EstimatedCostUsd);
    }

    [Fact]
    public async Task StreamAsync_WhenUsageFollowsFinishReasonInSeparateFrame_ShouldPersistUsageOnce()
    {
        var upstreamBeforeUsage = """
            data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}

            data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

            """;
        var upstreamUsageTail = """
            data: {"choices":[],"service_tier":"priority","usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}

            data: [DONE]

            """;
        var http = new DelayedTailHttpClientFactory(
            upstreamBeforeUsage,
            upstreamUsageTail,
            TimeSpan.FromMilliseconds(50));
        var logWriter = new CapturingLogWriter();
        var gateway = CreateGatewayForModel("model-a", http, logWriter);

        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }))
        {
            chunks.Add(chunk);
        }

        var done = Assert.Single(chunks, chunk => chunk.Type == GatewayChunkType.Done);
        Assert.Equal("stop", done.FinishReason);
        Assert.Equal(11, done.TokenUsage?.InputTokens);
        Assert.Equal(7, done.TokenUsage?.OutputTokens);
        Assert.Equal(11, logWriter.Done?.InputTokens);
        Assert.Equal(7, logWriter.Done?.OutputTokens);
        Assert.Equal("response_body", logWriter.Done?.TokenUsageSource);
        Assert.Equal("priority", logWriter.Done?.ServiceTier);
        Assert.Equal(1, logWriter.DoneCount);
        Assert.Contains("\"include_usage\":true", http.RequestBody);
    }

    [Fact]
    public async Task StreamAsync_WhenUsageSharesFinishReasonFrame_ShouldPersistUsageOnce()
    {
        var upstream = """
            data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}

            data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}

            data: [DONE]

            """;
        var http = new SequenceHttpClientFactory((200, upstream));
        var logWriter = new CapturingLogWriter();
        var gateway = CreateGatewayForModel("model-a", http, logWriter);

        var chunks = new List<GatewayStreamChunk>();
        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }))
        {
            chunks.Add(chunk);
        }

        var done = Assert.Single(chunks, chunk => chunk.Type == GatewayChunkType.Done);
        Assert.Equal(5, done.TokenUsage?.InputTokens);
        Assert.Equal(3, done.TokenUsage?.OutputTokens);
        Assert.Equal(5, logWriter.Done?.InputTokens);
        Assert.Equal(3, logWriter.Done?.OutputTokens);
        Assert.Equal(1, logWriter.DoneCount);
    }

    [Fact]
    public async Task StreamAsync_WhenTerminalFrameHasNoDoneOrEof_ShouldCompleteImmediately()
    {
        var upstream = """
            data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}

            data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

            """;
        var logWriter = new CapturingLogWriter();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var startedAt = new System.Diagnostics.Stopwatch();
        var gateway = CreateGatewayForModel(
            "model-a",
            new TerminalThenBlockingHttpClientFactory(upstream, () =>
            {
                // 已读完结束帧，开始等候 usage。从这里计时，排除冷启动与模型解析。
                startedAt.Start();
                cts.CancelAfter(TimeSpan.FromSeconds(1));
            }),
            logWriter);
        var chunks = new List<GatewayStreamChunk>();

        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }, cts.Token))
        {
            chunks.Add(chunk);
        }
        startedAt.Stop();

        Assert.False(cts.IsCancellationRequested);
        Assert.InRange(startedAt.ElapsedMilliseconds, 400, 999);
        Assert.Contains(chunks, chunk => chunk.Type == GatewayChunkType.Text && chunk.Content == "OK");
        Assert.Contains(chunks, chunk => chunk.Type == GatewayChunkType.Done && chunk.FinishReason == "stop");
        Assert.DoesNotContain(chunks, chunk => chunk.Type == GatewayChunkType.Error);
        Assert.NotNull(logWriter.Done);
        Assert.Equal("stop", logWriter.Done!.FinishReason);
        Assert.Null(logWriter.Done.InputTokens);
        Assert.Null(logWriter.Done.OutputTokens);
        Assert.Equal(1, logWriter.DoneCount);
    }

    [Fact]
    public async Task StreamAsync_WhenCallerCancelsDuringTerminalUsageDrain_ShouldKeepCancellationFailure()
    {
        var upstream = """
            data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}

            data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

            """;
        var logWriter = new CapturingLogWriter();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var waitingForUsage = false;
        var gateway = CreateGatewayForModel(
            "model-a",
            new TerminalThenBlockingHttpClientFactory(upstream, () =>
            {
                waitingForUsage = true;
                cts.CancelAfter(TimeSpan.FromMilliseconds(50));
            }),
            logWriter);
        var chunks = new List<GatewayStreamChunk>();

        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }, cts.Token))
        {
            chunks.Add(chunk);
        }

        Assert.True(waitingForUsage);
        Assert.True(cts.IsCancellationRequested);
        Assert.Contains(chunks, chunk => chunk.Type == GatewayChunkType.Error);
        Assert.NotNull(logWriter.Error);
        Assert.NotNull(logWriter.Done);
        Assert.Equal("failed", logWriter.Done!.Status);
        Assert.Equal("OK", logWriter.Done.AnswerText);
        Assert.Equal(1, logWriter.DoneCount);
    }

    [Theory]
    [InlineData(429, "provider a rate limited", false)]
    [InlineData(403, "The request failed because your account has an overdue balance.", true)]
    public async Task SendRawWithResolutionAsync_WhenAutoProviderReturnsRetryableStatus_ShouldUseNextCandidate(int firstStatus, string firstMessage, bool billingAlert)
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DefaultPool",
            ActualModel = "image-model-a",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
            RetryCandidates =
            [
                new ModelResolutionResult
                {
                    Success = true,
                    ResolutionType = "DefaultPool",
                    ActualModel = "image-model-b",
                    ActualPlatformId = "platform-b",
                    ActualPlatformName = "Provider B",
                    PlatformType = "openai",
                    Protocol = "openai",
                    ApiUrl = "https://provider-b.example.com",
                    ApiKey = "sk-b"
                }
            ]
        };
        var http = new SequenceHttpClientFactory(
            (firstStatus, new JsonObject { ["error"] = new JsonObject { ["message"] = firstMessage }, ["usage"] = new JsonObject { ["prompt_tokens"] = 2, ["completion_tokens"] = 1, ["cost"] = 0.01m } }.ToJsonString()),
            (200, "{\"data\":[{\"url\":\"https://cdn.example.com/image-from-b.png\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":3,\"cost\":0.04}}"));
        http.ResponseHeaders.Enqueue(new() { ["x-request-id"] = "receipt-failed" });
        http.ResponseHeaders.Enqueue(new() { ["x-request-id"] = "receipt-succeeded" });
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), logWriter);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/images/generations",
            RequestBody = new JsonObject
            {
                ["prompt"] = "draw a clean icon"
            }
        }, resolution);

        Assert.True(response.Success);
        Assert.Equal(billingAlert ? 1 : 0, response.Resolution!.BillingAlerts.Count);
        if (billingAlert) Assert.Equal(new GatewayBillingAlert(GatewayBillingFailure.AccountOverdue, "Provider A", "image-model-a"), Assert.Single(response.Resolution.BillingAlerts));
        Assert.Equal("image-model-b", response.Resolution?.ActualModel);
        Assert.Contains("image-from-b", response.Content);
        Assert.Equal(2, http.RequestBodies.Count);
        Assert.Contains("\"model\":\"image-model-a\"", http.RequestBodies[0]);
        Assert.Contains("\"model\":\"image-model-b\"", http.RequestBodies[1]);
        Assert.NotNull(logWriter.Done);
        Assert.Equal("Provider B", logWriter.Done!.Provider);
        Assert.Equal("image-model-b", logWriter.Done.Model);
        var attempts = logWriter.Done.ProviderAttempts!;
        Assert.Equal(2, attempts.Count(a => a.Stage == "send"));
        Assert.Equal("failed", attempts[0].Status);
        Assert.Equal(firstStatus, attempts[0].StatusCode);
        Assert.True(attempts[0].ReachedProvider);
        Assert.Equal("succeeded", attempts[1].Status);
        Assert.Equal(200, attempts[1].StatusCode);
        Assert.True(attempts[1].ReachedProvider);
        Assert.NotNull(attempts[0].AttemptId);
        Assert.NotNull(attempts[1].AttemptId);
        Assert.NotEqual(attempts[0].AttemptId, attempts[1].AttemptId);
        Assert.Equal(0.01m, attempts[0].ProviderReportedCost);
        Assert.Equal(2, attempts[0].InputTokens);
        Assert.Equal(1, attempts[0].OutputTokens);
        Assert.Equal("receipt-failed", attempts[0].ProviderRequestId);
        Assert.Equal("receipt-succeeded", attempts[1].ProviderRequestId);
        Assert.Equal(0.04m, attempts[1].ProviderReportedCost);
        Assert.Equal(5, attempts[1].InputTokens);
        Assert.Equal(3, attempts[1].OutputTokens);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenRetryBuildFails_ShouldNotMarkCandidateAsReachedProvider()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DefaultPool",
            ActualModel = "image-model-a",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
            RetryCandidates =
            [
                new ModelResolutionResult
                {
                    Success = true,
                    ResolutionType = "DefaultPool",
                    ActualModel = "image-model-b",
                    ActualPlatformId = "platform-b",
                    ActualPlatformName = "Provider B",
                    ApiUrl = "https://provider-b.example.com",
                    ApiKey = "sk-b",
                    IsExchange = true,
                    ExchangeTransformerType = "missing-transformer"
                }
            ]
        };
        var http = new SequenceHttpClientFactory(
            (429, "{\"error\":{\"message\":\"provider a rate limited\"}}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), logWriter);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/images/generations",
            RequestBody = new JsonObject
            {
                ["prompt"] = "draw a clean icon"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("EXCHANGE_TRANSFORMER_NOT_FOUND", response.ErrorCode);
        Assert.Single(http.RequestBodies);
        Assert.NotNull(logWriter.Done);
        var attempts = logWriter.Done!.ProviderAttempts!.Where(a => a.Stage == "send").ToList();
        Assert.Equal(2, attempts.Count);
        Assert.True(attempts[0].ReachedProvider);
        Assert.False(attempts[1].ReachedProvider);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenTransportThrows_ShouldPersistReachedProviderAttempt()
    {
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            new ThrowingHttpClientFactory(),
            new TestLogger<LlmGateway>(),
            logWriter);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/images/generations",
            RequestBody = new JsonObject { ["prompt"] = "draw a clean icon" }
        }, new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DirectModel",
            ActualModel = "image-model-a",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a"
        });

        Assert.False(response.Success);
        Assert.NotNull(logWriter.Done);
        var attempt = Assert.Single(logWriter.Done!.ProviderAttempts!, a => a.Stage == "send");
        Assert.True(attempt.ReachedProvider);
        Assert.Equal("failed", attempt.Status);
    }

    [Theory]
    [InlineData("gpt-5",false)]
    [InlineData("gpt-5.6-terra",true)]
    [InlineData("openai/gpt-5.6-terra",true)]
    public async Task ModelUpgradeCanary_Gpt5FinalWireRetainsBoundedNormalizedParameters(string model,bool reasoningNone)
    {
        var http = new SequenceHttpClientFactory((200,"{\"choices\":[{\"message\":{\"content\":\"OK\"}}]}"));
        var gateway = new LlmGateway(new InMemoryModelResolver(),http,new TestLogger<LlmGateway>());
        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest {
            AppCallerCode=AppCallerRegistry.System.HealthProbe.Chat,ModelType=ModelTypes.Chat,RequiredOfferingId="fixed-route",
            Context=new GatewayRequestContext { SourceTask="ModelUpgradeCanaryWorker:bounded-request" },
            RequestBody=new JsonObject { ["messages"]=new JsonArray(new JsonObject { ["role"]="user",["content"]="Reply OK." }),
                ["max_tokens"]=16,["stream"]=false }
        },new GatewayModelResolution { Success=true,ActualModel=model,ActualPlatformId="official",ActualPlatformName="OpenAI",
            PlatformType="openai",Protocol="openai",ApiUrl="https://api.openai.com",ApiKey="test",OfferingId="fixed-route",MaxTokens=1024 });
        Assert.True(response.Success,response.ErrorMessage);
        var body=JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal(16,(int?)body["max_completion_tokens"]);
        Assert.False(body.ContainsKey("max_tokens"));
        Assert.Equal(reasoningNone,body.ContainsKey("reasoning_effort"));
        if(reasoningNone) Assert.Equal("none",(string?)body["reasoning_effort"]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenGpt56UsesDefaultChatEndpoint_ShouldNormalizeLegacyParameters()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DirectModel",
            ActualModel = "gpt-5.6-terra",
            ActualPlatformId = "openai-platform",
            ActualPlatformName = "OpenAI",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.openai.com",
            ApiKey = "sk-test-key"
        };
        var http = new SequenceHttpClientFactory();
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = AppCallerRegistry.System.HealthProbe.Chat,
            ModelType = ModelTypes.Chat,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["max_tokens"] = 8,
                ["stream"] = false
            }
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal("https://api.openai.com/v1/chat/completions", Assert.Single(http.RequestUris));
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("gpt-5.6-terra", (string?)body["model"]);
        Assert.Equal("none", (string?)body["reasoning_effort"]);
        Assert.Equal(8, (int?)body["max_completion_tokens"]);
        Assert.False(body.ContainsKey("max_tokens"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenOpenRouter_ShouldPrefixAppAttributionTitle()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "Pinned",
            ActualModel = "deepseek/deepseek-chat",
            ActualPlatformId = "openrouter",
            ActualPlatformName = "OpenRouter",
            PlatformType = "openrouter",
            Protocol = "openai",
            ApiUrl = "https://openrouter.ai/api/v1",
            ApiKey = "sk-test",
        };
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}"));
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["OpenRouter:Referer"] = "https://map.example.test/path",
            })
            .Build();
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter(),
            configuration: configuration);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "product-agent.marketing-consult::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var headers = Assert.Single(http.RequestHeaders);
        Assert.Equal("https://map.example.test", Assert.Single(headers["HTTP-Referer"]));
        Assert.Equal("G-product-agent.marketing-consult::chat", Assert.Single(headers["X-OpenRouter-Title"]));
        Assert.False(headers.ContainsKey("X-Title"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenLogicalImageOfferingReturnsNotFound_ShouldTryNextOffering()
    {
        var googleCandidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-google",
            OfferingTargetKind = "model",
            ActualModel = "gemini-2.5-flash-image",
            ActualPlatformId = "google-platform",
            ActualPlatformName = "Google",
            PlatformType = "google",
            Protocol = "google",
            ApiUrl = "https://generativelanguage.googleapis.com",
            ApiKey = "google-key",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-openai",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-2",
            ActualPlatformId = "openai-platform",
            ActualPlatformName = "OpenAI",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.openai.example.com/v1",
            ApiKey = "openai-key",
            RetryCandidates = [googleCandidate],
        };
        var http = new SequenceHttpClientFactory(
            (404, "{\"error\":{\"message\":\"model or endpoint not supported by this provider\"}}"),
            (200, "{\"candidates\":[{\"content\":{\"parts\":[{\"inlineData\":{\"mimeType\":\"image/png\",\"data\":\"aW1hZ2U=\"}}]}}]}"));
        var gateway = new LlmGateway(
            new TrackingModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            EndpointPath = "images/generations",
            RequestBody = new JsonObject
            {
                ["prompt"] = "draw a clean icon",
                ["n"] = 1,
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a clean icon",
                Count = 1,
                Size = "1024x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal("offering-google", response.Resolution?.OfferingId);
        Assert.Equal(2, http.RequestUris.Count);
        Assert.Contains("images/generations", http.RequestUris[0]);
        Assert.Contains("gemini-2.5-flash-image:generateContent", http.RequestUris[1]);
        Assert.Contains("\"prompt\":\"draw a clean icon\"", http.RequestBodies[0]);
        Assert.Contains("\"contents\"", http.RequestBodies[1]);
        Assert.Contains("\"generationConfig\"", http.RequestBodies[1]);
        Assert.DoesNotContain("\"prompt\":", http.RequestBodies[1]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenCanonicalOpenRouterImagesApiHasSize_ShouldUseDedicatedEndpointAndPreserveAspectRatio()
    {
        var openRouterCandidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-openrouter",
            OfferingTargetKind = "model",
            ActualModel = "openai/gpt-image-2",
            ActualPlatformId = "openrouter-platform",
            ActualPlatformName = "OpenRouter",
            PlatformType = "openai",
            Protocol = "openrouter-image",
            ApiUrl = "https://openrouter.ai/api",
            ApiKey = "openrouter-key",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-google",
            OfferingTargetKind = "model",
            ActualModel = "gemini-2.5-flash-image",
            ActualPlatformId = "google-platform",
            ActualPlatformName = "Google",
            PlatformType = "google",
            Protocol = "google",
            ApiUrl = "https://generativelanguage.googleapis.com",
            ApiKey = "google-key",
            RetryCandidates = [openRouterCandidate],
        };
        var http = new SequenceHttpClientFactory(
            (404, "{\"error\":{\"message\":\"model unavailable\"}}"),
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            RequestBody = new JsonObject { ["prompt"] = "draw a portrait poster" },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a portrait poster",
                Count = 1,
                Size = "768x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal(2, http.RequestBodies.Count);
        Assert.Contains("/images", http.RequestUris[1]);
        Assert.DoesNotContain("chat/completions", http.RequestUris[1]);
        var body = JsonNode.Parse(http.RequestBodies[1])!.AsObject();
        Assert.True(
            body["aspect_ratio"]?.GetValue<string>() == "3:4",
            body.ToJsonString());
        var prompt = body["prompt"]?.GetValue<string>();
        Assert.NotNull(prompt);
        Assert.StartsWith("[输出尺寸要求 / OUTPUT SIZE，最高优先级]", prompt);
        Assert.Contains("严格宽高比 3:4", prompt);
        Assert.EndsWith("draw a portrait poster", prompt);
        Assert.False(body.ContainsKey("modalities"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenProviderCandidateDisablesSize_ShouldRemovePreviousDirective()
    {
        var candidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-candidate",
            OfferingTargetKind = "model",
            ActualModel = "candidate-image-model",
            ActualPlatformId = "candidate-platform",
            ActualPlatformName = "Candidate",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://candidate.example.com/v1",
            ApiKey = "candidate-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.none"] = true,
            },
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-primary",
            OfferingTargetKind = "model",
            ActualModel = "primary-image-model",
            ActualPlatformId = "primary-platform",
            ActualPlatformName = "Primary",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://primary.example.com/v1",
            ApiKey = "primary-key",
            RetryCandidates = [candidate],
        };
        var legacyPrompt = "[输出尺寸要求 / OUTPUT SIZE，最高优先级] 目标画布 768x1024，严格宽高比 3:4，竖版 / portrait。不要改变画幅。\ndraw a poster";
        var http = new SequenceHttpClientFactory(
            (404, "{\"error\":{\"message\":\"model unavailable\"}}"),
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            RequestBody = new JsonObject
            {
                ["prompt"] = legacyPrompt,
                ["size"] = "768x1024",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = legacyPrompt,
                Count = 1,
                Size = "768x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal(2, http.RequestBodies.Count);
        var candidateBody = JsonNode.Parse(http.RequestBodies[1])!.AsObject();
        Assert.Equal("draw a poster", candidateBody["prompt"]?.GetValue<string>());
        Assert.False(candidateBody.ContainsKey("size"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenProviderCandidateUsesMultipart_ShouldPreserveAllImagesAndMask()
    {
        var candidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-candidate",
            OfferingTargetKind = "model",
            ActualModel = "candidate-image-model",
            ActualPlatformId = "candidate-platform",
            ActualPlatformName = "Candidate",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://candidate.example.com/v1",
            ApiKey = "candidate-key",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-primary",
            OfferingTargetKind = "model",
            ActualModel = "primary-chat-image-model",
            ActualPlatformId = "primary-platform",
            ActualPlatformName = "Primary",
            PlatformType = "openai",
            Protocol = "openrouter",
            ApiUrl = "https://primary.example.com/v1",
            ApiKey = "primary-key",
            RetryCandidates = [candidate],
        };
        var http = new SequenceHttpClientFactory(
            (404, "{\"error\":{\"message\":\"model unavailable\"}}"),
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            EndpointPath = "chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray(new JsonObject
                {
                    ["role"] = "user",
                    ["content"] = "combine the references",
                }),
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "combine the references",
                Count = 1,
                Size = "1024x1024",
                Images = [ImageInputTestData.DataUri(seed: 1), ImageInputTestData.DataUri(seed: 2)],
                MaskBase64 = ImageInputTestData.DataUri(),
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal(2, http.RequestBodies.Count);
        var candidateBody = http.RequestBodies[1];
        Assert.Contains("input-1.png", candidateBody);
        Assert.Contains("input-2.png", candidateBody);
        Assert.Contains("mask.png", candidateBody);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_UsesUpstreamModelSizeCapabilityBeforeLegacyAdapterTable()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "custom-image",
            ActualModel = "vendor/new-image-model",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openrouter-image",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.prompt"] = true,
                ["image_size.field.aspect_ratio"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "custom-image",
            RequestBody = new JsonObject
            {
                ["model"] = "legacy-model",
                ["prompt"] = "legacy prompt",
                ["size"] = "768x1024",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "768x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.True(body["aspect_ratio"]?.GetValue<string>() == "3:4", body.ToJsonString());
        Assert.StartsWith(
            "[输出尺寸要求 / OUTPUT SIZE，最高优先级]",
            body["prompt"]?.GetValue<string>());
        Assert.Equal("vendor/new-image-model", body["model"]?.GetValue<string>());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenExplicitFieldOverridesAdapter_ShouldKeepEffectiveWireSize()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "dall-e-3",
            ActualModel = "dall-e-3",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.field.size"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "dall-e-3",
            RequestBody = new JsonObject
            {
                ["model"] = "dall-e-3",
                ["prompt"] = "draw a poster",
                ["size"] = "1024x1792",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "768x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("1024x1792", body["size"]?.GetValue<string>());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenCallerAlreadyBuiltRetryWireRequest_ShouldPreserveEndpointAndSize()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "custom-image",
            ActualModel = "vendor/image-model",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.prompt"] = true,
                ["image_size.field.size"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "custom-image",
            EndpointPath = "chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray(
                    new JsonObject
                    {
                        ["role"] = "system",
                        ["content"] = "keep this system instruction unchanged",
                    },
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["content"] = "[输出尺寸要求 / OUTPUT SIZE，最高优先级] 目标画布 1024x1024，严格宽高比 1:1，正方形 / square。不要改变画幅。\ndraw a poster",
                    }),
                ["modalities"] = new JsonArray("image", "text"),
                ["size"] = "1024x1536",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "1024x1536",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Contains("chat/completions", Assert.Single(http.RequestUris));
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.True(
            body["size"]?.GetValue<string>() == "1024x1536",
            body.ToJsonString());
        Assert.NotNull(body["modalities"]);
        Assert.False(body.ContainsKey("prompt"));
        Assert.Equal(
            "keep this system instruction unchanged",
            body["messages"]?[0]?["content"]?.GetValue<string>());
        Assert.StartsWith(
            "[输出尺寸要求 / OUTPUT SIZE，最高优先级]",
            body["messages"]?[1]?["content"]?.GetValue<string>());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenRetryUsesNoneCapability_ShouldRemoveLegacySizeControls()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "custom-image",
            ActualModel = "vendor/image-model",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.none"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "custom-image",
            EndpointPath = "chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray(new JsonObject
                {
                    ["role"] = "user",
                    ["content"] = "[输出尺寸要求 / OUTPUT SIZE，最高优先级] 目标画布 1024x1536，严格宽高比 2:3，竖版 / portrait。不要改变画幅。\ndraw a poster",
                }),
                ["modalities"] = new JsonArray("image", "text"),
                ["size"] = "1024x1536",
                ["image_config"] = new JsonObject { ["aspect_ratio"] = "2:3" },
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "1024x1536",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Contains("chat/completions", Assert.Single(http.RequestUris));
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.False(body.ContainsKey("size"));
        Assert.False(body.ContainsKey("image_config"));
        Assert.Equal("draw a poster", body["messages"]?[0]?["content"]?.GetValue<string>());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenInitialRequestInherits_ShouldPreserveLegacyAdapterWireFields()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "flux-custom",
            ActualModel = "flux-custom",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "flux-custom",
            RequestBody = new JsonObject
            {
                ["model"] = "flux-custom",
                ["prompt"] = "draw a poster",
                ["width"] = 768,
                ["height"] = 1024,
                ["guidance_scale"] = 3.5,
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "768x1024",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal(768, body["width"]?.GetValue<int>());
        Assert.Equal(1024, body["height"]?.GetValue<int>());
        Assert.Equal(3.5, body["guidance_scale"]?.GetValue<double>());
        Assert.False(body.ContainsKey("size"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenCanonicalOnlyInheritsKnownModel_ShouldUseRegistryContract()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "gpt-image-1.5-preview",
            ActualModel = "gpt-image-1.5-preview",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "gpt-image-1.5-preview",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a poster",
                Count = 1,
                Size = "1024x1536",
                ResponseFormat = "b64_json",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.True(
            body["size"]?.GetValue<string>() == "1024x1536",
            body.ToJsonString());
        Assert.False(body.ContainsKey("response_format"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenInitialMultipartHasNoneCapability_ShouldRemoveLegacySizeField()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "custom-image-edit",
            ActualModel = "vendor/image-edit-model",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.none"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.edit::generation",
            ModelType = "generation",
            ExpectedModel = "custom-image-edit",
            EndpointPath = "images/edits",
            IsMultipart = true,
            MultipartFields = new Dictionary<string, object>
            {
                ["prompt"] = "legacy prompt",
                ["size"] = "768x1024",
            },
            MultipartFiles = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>
            {
                ["image"] = ("input.png", ImageInputTestData.Create(), "image/png"),
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "edit the poster",
                Count = 1,
                Size = "768x1024",
                Images = [ImageInputTestData.DataUri()],
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = Assert.Single(http.RequestBodies);
        Assert.Contains("legacy prompt", body);
        Assert.DoesNotContain("name=size", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("name=\"size\"", body, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenGoogleUsesImageConfigCapability_ShouldKeepNativeNesting()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "google-image",
            ActualModel = "gemini-2.5-flash-image",
            ActualPlatformId = "google-provider",
            ActualPlatformName = "Google",
            PlatformType = "google",
            Protocol = "google",
            ApiUrl = "https://generativelanguage.googleapis.com",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.field.image_config_aspect_ratio"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200,
            "{\"candidates\":[{\"content\":{\"parts\":[{\"inlineData\":{\"mimeType\":\"image/png\",\"data\":\"aW1hZ2U=\"}}]}}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "google-image",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a portrait poster",
                Count = 1,
                Size = "1536x2048",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal(
            "3:4",
            body["generationConfig"]?["imageConfig"]?["aspectRatio"]?.GetValue<string>());
        Assert.Equal(
            "2K",
            body["generationConfig"]?["imageConfig"]?["imageSize"]?.GetValue<string>());
        Assert.False(body.ContainsKey("image_config"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenAspectRatioCapabilityHasResolutionTier_ShouldPreserveTier()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "jimeng-image",
            ActualModel = "jimeng-ai-4.0",
            ActualPlatformId = "provider-1",
            ActualPlatformName = "Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com/v1",
            ApiKey = "test-key",
            ParameterCapabilities = new Dictionary<string, bool>
            {
                ["image_size.field.aspect_ratio"] = true,
            },
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "jimeng-image",
            EndpointPath = "images/generations",
            RequestBody = new JsonObject
            {
                ["model"] = "jimeng-ai-4.0",
                ["prompt"] = "draw a landscape",
                ["aspect_ratio"] = "3:2",
                ["resolution"] = "2K",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a landscape",
                Count = 1,
                Size = "2048x1365",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("3:2", body["aspect_ratio"]?.GetValue<string>());
        Assert.Equal("2K", body["resolution"]?.GetValue<string>());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenOfferingIsRequired_ShouldNotRetryAnotherOffering()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-video",
            LogicalModelPublicId = "video-model",
            OfferingId = "offering-a",
            OfferingTargetKind = "model",
            ActualModel = "video-model-a",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
            RetryCandidates =
            [
                new ModelResolutionResult
                {
                    Success = true,
                    ResolutionType = "LogicalModel",
                    LogicalModelId = "logical-video",
                    LogicalModelPublicId = "video-model",
                    OfferingId = "offering-b",
                    OfferingTargetKind = "model",
                    ActualModel = "video-model-b",
                    ActualPlatformId = "platform-b",
                    ActualPlatformName = "Provider B",
                    PlatformType = "openai",
                    Protocol = "openai",
                    ApiUrl = "https://provider-b.example.com",
                    ApiKey = "sk-b",
                }
            ]
        };
        var http = new SequenceHttpClientFactory(
            (503, "{\"error\":{\"message\":\"temporary polling failure\"}}"),
            (200, "{\"status\":\"completed\"}"));
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            RequiredOfferingId = "offering-a",
            AppCallerCode = AppCallerRegistry.VideoAgent.VideoGen.Generate,
            ModelType = ModelTypes.VideoGen,
            EndpointPath = "/videos/job-1",
            HttpMethod = "GET",
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal(503, response.StatusCode);
        Assert.Single(http.RequestUris);
        Assert.Contains("provider-a.example.com", http.RequestUris[0]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenOpenRouterImageProtocol_ShouldUseDedicatedImageApi()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-openrouter-image",
            OfferingTargetKind = "model",
            ActualModel = "openai/gpt-image-2",
            ActualPlatformId = "openrouter-platform",
            ActualPlatformName = "OpenRouter",
            PlatformType = "openai",
            Protocol = "openrouter-image",
            ApiUrl = "https://openrouter.ai/api",
            ApiKey = "openrouter-key",
        };
        var http = new SequenceHttpClientFactory(
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\",\"media_type\":\"image/png\"}]}"));
        var gateway = new LlmGateway(
            new TrackingModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());
        var prompt = "merge both references into a poster";
        var imageA = ImageInputTestData.DataUri(seed: 1);
        var imageB = ImageInputTestData.DataUri(seed: 2);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = prompt,
                Count = 1,
                Size = "1024x1024",
                Images = [imageA, imageB],
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal("https://openrouter.ai/api/v1/images", Assert.Single(http.RequestUris));
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("openai/gpt-image-2", body["model"]?.GetValue<string>());
        Assert.Contains(prompt, body["prompt"]?.GetValue<string>());
        Assert.Contains("1024x1024", body["prompt"]?.GetValue<string>());
        Assert.Null(body["size"]);
        Assert.Equal(2, body["input_references"]?.AsArray().Count);
        Assert.Null(body["messages"]);
        Assert.Null(body["modalities"]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenFirstImageRequestIsAlreadyAdapted_ShouldPreserveRemovedParameters()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-adaptive-image",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-2-all",
            ActualPlatformId = "adaptive-platform",
            ActualPlatformName = "Adaptive Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://adaptive.example.com/v1",
            ApiKey = "adaptive-key",
        };
        var http = new SequenceHttpClientFactory(
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new TrackingModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            EndpointPath = "images/generations",
            RequestBody = new JsonObject
            {
                ["model"] = "gpt-image-2-all",
                ["prompt"] = "draw a clean icon",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a clean icon",
                Count = 4,
                Size = "1536x1024",
                ResponseFormat = "b64_json",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("gpt-image-2-all", body["model"]?.GetValue<string>());
        Assert.Equal("draw a clean icon", body["prompt"]?.GetValue<string>());
        Assert.Null(body["size"]);
        Assert.Null(body["n"]);
        Assert.Null(body["response_format"]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenSameProtocolFallbackUsesAdaptiveModel_ShouldReapplyModelParameters()
    {
        var adaptiveCandidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-adaptive",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-2-all",
            ActualPlatformId = "adaptive-platform",
            ActualPlatformName = "Adaptive Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://adaptive.example.com/v1",
            ApiKey = "adaptive-key",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-standard",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "standard-platform",
            ActualPlatformName = "Standard Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://standard.example.com/v1",
            ApiKey = "standard-key",
            RetryCandidates = [adaptiveCandidate],
        };
        var http = new SequenceHttpClientFactory(
            (404, "{\"error\":{\"message\":\"model not found\"}}"),
            (200, "{\"data\":[{\"b64_json\":\"aW1hZ2U=\"}]}"));
        var gateway = new LlmGateway(
            new TrackingModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            EndpointPath = "images/generations",
            RequestBody = new JsonObject
            {
                ["model"] = "gpt-image-1",
                ["prompt"] = "draw a clean icon",
                ["n"] = 4,
                ["size"] = "1536x1024",
                ["response_format"] = "b64_json",
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw a clean icon",
                Count = 4,
                Size = "1536x1024",
                ResponseFormat = "b64_json",
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal(2, http.RequestBodies.Count);
        var firstBody = JsonNode.Parse(http.RequestBodies[0])!.AsObject();
        Assert.Equal("gpt-image-1", firstBody["model"]?.GetValue<string>());
        Assert.Equal(4, firstBody["n"]?.GetValue<int>());
        Assert.Equal("1536x1024", firstBody["size"]?.GetValue<string>());
        Assert.Equal("b64_json", firstBody["response_format"]?.GetValue<string>());
        var fallbackBody = JsonNode.Parse(http.RequestBodies[1])!.AsObject();
        Assert.Equal("gpt-image-2-all", fallbackBody["model"]?.GetValue<string>());
        Assert.Contains("draw a clean icon", fallbackBody["prompt"]?.GetValue<string>());
        Assert.Contains("1536x1024", fallbackBody["prompt"]?.GetValue<string>());
        Assert.Equal(4, fallbackBody["n"]?.GetValue<int>());
        Assert.Null(fallbackBody["size"]);
        Assert.Null(fallbackBody["response_format"]);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenValidMultiImageRequestGetsFalseEmptyInput_ShouldTryNextOffering()
    {
        var googleCandidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-google",
            OfferingTargetKind = "model",
            ActualModel = "gemini-2.5-flash-image",
            ActualPlatformId = "google-platform",
            ActualPlatformName = "Google",
            PlatformType = "google",
            Protocol = "google",
            ApiUrl = "https://generativelanguage.googleapis.com",
            ApiKey = "google-key",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            ExpectedModel = "image2",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-openrouter",
            OfferingTargetKind = "model",
            ActualModel = "openai/gpt-5.4-image-2",
            ActualPlatformId = "openrouter-platform",
            ActualPlatformName = "OpenRouter",
            PlatformType = "openai",
            Protocol = "openrouter-image",
            ApiUrl = "https://openrouter.ai/api",
            ApiKey = "openrouter-key",
            RetryCandidates = [googleCandidate],
        };
        var http = new SequenceHttpClientFactory(
            (400, "{\"error\":{\"message\":\"Input must have at least 1 token.\"}}"),
            (200, "{\"candidates\":[{\"content\":{\"parts\":[{\"inlineData\":{\"mimeType\":\"image/png\",\"data\":\"aW1hZ2U=\"}}]}}]}"));
        var multiImageResolver = new TrackingModelResolver();
        var gateway = new LlmGateway(
            multiImageResolver,
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());
        var prompt = "use the second reference as the style seed";
        var imageA = ImageInputTestData.DataUri(seed: 1);
        var imageB = ImageInputTestData.DataUri(seed: 2);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            ExpectedModel = "image2",
            EndpointPath = "images",
            RequestBody = new JsonObject
            {
                ["model"] = "openai/gpt-5.4-image-2",
                ["prompt"] = prompt,
                ["input_references"] = new JsonArray(
                    new JsonObject { ["type"] = "image_url", ["image_url"] = new JsonObject { ["url"] = imageA } },
                    new JsonObject { ["type"] = "image_url", ["image_url"] = new JsonObject { ["url"] = imageB } }),
            },
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = prompt,
                Count = 1,
                Images = [imageA, imageB],
            },
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal("offering-google", response.Resolution?.OfferingId);
        Assert.Equal(2, http.RequestUris.Count);
        Assert.EndsWith("/images", http.RequestUris[0]);
        Assert.Contains("gemini-2.5-flash-image:generateContent", http.RequestUris[1]);
        Assert.Contains(prompt, http.RequestBodies[0]);
        Assert.Contains("input_references", http.RequestBodies[0]);
        Assert.Equal(2, CountOccurrences(http.RequestBodies[0], "data:image/png;base64"));
        Assert.Contains(prompt, http.RequestBodies[1]);
        Assert.Equal(2, CountOccurrences(http.RequestBodies[1], "inline_data"));
        Assert.Equal(["offering-openrouter"], multiImageResolver.UnavailableOfferingIds);
        Assert.Equal(["offering-google"], multiImageResolver.SuccessfulOfferingIds);
    }

    [Fact]
    public void ShouldRetryRawProviderResponse_WhenOrdinaryBadRequest_ShouldNotRetry()
    {
        var request = new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an icon",
                Images = [ImageInputTestData.DataUri()],
            },
        };

        Assert.False(LlmGateway.ShouldRetryRawProviderResponse(
            400,
            "{\"error\":{\"message\":\"invalid image size\"}}",
            request));
        Assert.False(LlmGateway.ShouldQuarantineRawProviderResponse(
            400,
            "{\"error\":{\"message\":\"invalid image size\"}}",
            request));
        Assert.False(LlmGateway.ShouldQuarantineRawProviderResponse(
            429,
            "{\"error\":{\"message\":\"rate limited\"}}",
            request));
    }

    [Theory]
    [InlineData(400, "Input must have at least 1 token.")]
    [InlineData(400, "No endpoints found that support image output")]
    [InlineData(401, "invalid credentials")]
    [InlineData(404, "model not found")]
    public void ShouldQuarantineRawProviderResponse_WhenImageOfferingIsPermanentlyInvalid_ShouldReturnTrue(
        int statusCode,
        string message)
    {
        var request = new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "merge both references",
                Images = [ImageInputTestData.DataUri()],
            },
        };

        Assert.True(LlmGateway.ShouldQuarantineRawProviderResponse(
            statusCode,
            $"{{\"error\":{{\"message\":\"{message}\"}}}}",
            request));
    }

    [Theory]
    [InlineData(401, "invalid credentials")]
    [InlineData(402, "payment required")]
    [InlineData(403, "access denied")]
    [InlineData(404, "model not found")]
    public void ShouldQuarantineRawProviderResponse_WhenNonImageOfferingIsDeterministicallyInvalid_ShouldReturnTrue(
        int statusCode,
        string message)
    {
        var request = new GatewayRawRequest
        {
            AppCallerCode = "transcript-agent.audio::asr",
            ModelType = "asr",
            RequestBody = new JsonObject { ["audio"] = "fixture" },
        };

        Assert.True(LlmGateway.ShouldQuarantineRawProviderResponse(
            statusCode,
            $"{{\"error\":{{\"message\":\"{message}\"}}}}",
            request));
        Assert.False(LlmGateway.ShouldQuarantineRawProviderResponse(
            400,
            "{\"error\":{\"message\":\"invalid audio payload\"}}",
            request));
    }

    [Theory]
    [InlineData("/videos/job-expired", "video job not found")]
    [InlineData("/videos/job-expired/content", "requested video does not exist")]
    [InlineData("/videos/job-expired", "not found")]
    public void ShouldQuarantineRawProviderResponse_WhenVideoResourceIsMissing_ShouldReturnFalse(
        string endpointPath,
        string message)
    {
        var request = new GatewayRawRequest
        {
            AppCallerCode = "video-agent.video::generation",
            ModelType = "video",
            EndpointPath = endpointPath,
            RequestBody = new JsonObject(),
        };

        Assert.False(LlmGateway.ShouldQuarantineRawProviderResponse(
            404,
            $"{{\"error\":{{\"message\":\"{message}\"}}}}",
            request));
    }

    [Theory]
    [InlineData(400, "content_policy_violation")]
    [InlineData(403, "content_filter")]
    [InlineData(403, "moderation_blocked")]
    [InlineData(403, "unsafe content")]
    [InlineData(403, "Your request was rejected by the safety system due to content policy.")]
    [InlineData(422, "Image blocked by safety policy")]
    [InlineData(500, "unsafe content")]
    public void ShouldQuarantineRawProviderResponse_WhenContentPolicyRejectsImage_ShouldReturnFalse(
        int statusCode,
        string message)
    {
        var request = new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an image",
                Images = [ImageInputTestData.DataUri()],
            },
        };

        var responseBody = $"{{\"error\":{{\"message\":\"{message}\"}}}}";
        Assert.True(LlmGateway.IsContentPolicyDenial(statusCode, responseBody));
        Assert.False(LlmGateway.ShouldRetryRawProviderResponse(statusCode, responseBody, request));
        Assert.False(LlmGateway.ShouldQuarantineRawProviderResponse(statusCode, responseBody, request));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenContentPolicyRejectsAllCandidates_ShouldNotDamageRouteHealth()
    {
        var retryCandidate = new ModelResolutionResult
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-b",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "platform-b",
            ActualPlatformName = "Provider B",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-b.example.com",
            ApiKey = "sk-b",
        };
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-a",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
            RetryCandidates = [retryCandidate],
        };
        const string denial = "{\"error\":{\"message\":\"Request blocked by safety policy\"}}";
        var http = new SequenceHttpClientFactory((403, denial), (403, denial));
        var resolver = new TrackingModelResolver();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            RequiredLogicalModelPublicId = "image2",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an image",
                Images = [ImageInputTestData.DataUri()],
            },
        }, resolution);

        Assert.False(response.Success);
        Assert.Single(http.RequestUris);
        Assert.Empty(resolver.UnavailableOfferingIds);
        Assert.Empty(resolver.FailedOfferingIds);
    }

    [Theory]
    [InlineData(400, "invalid image size")]
    [InlineData(422, "invalid mask image")]
    [InlineData(429, "rate limited")]
    public async Task SendRawWithResolutionAsync_WhenRequestLevel4xxOccurs_ShouldNotDamageRouteHealth(
        int statusCode,
        string message)
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-a",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
        };
        var http = new SequenceHttpClientFactory((statusCode, $"{{\"error\":{{\"message\":\"{message}\"}}}}"));
        var resolver = new TrackingModelResolver();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            RequiredLogicalModelPublicId = "image2",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an image",
                Images = [ImageInputTestData.DataUri()],
            },
        }, resolution);

        Assert.False(response.Success);
        Assert.Empty(resolver.UnavailableOfferingIds);
        Assert.Empty(resolver.FailedOfferingIds);
    }

    [Theory]
    [InlineData(429, "{\"error\":{\"type\":\"insufficient_quota\",\"message\":\"You exceeded your current quota\"}}", "LLM_QUOTA_EXCEEDED")]
    [InlineData(403, "{\"error\":{\"message\":\"user quota is not enough\"}}", "LLM_QUOTA_EXCEEDED")]
    [InlineData(403, "{\"error\":{\"code\":\"AccountOverdue\",\"message\":\"The request was rejected\"}}", "LLM_ACCOUNT_OVERDUE")]
    [InlineData(403, "{\"error\":{\"message\":\"The request failed because your account has an overdue balance.\"}}", "LLM_ACCOUNT_OVERDUE")]
    [InlineData(403, "{\"error\":{\"code\":\"insufficient_balance\",\"message\":\"The request was rejected\"}}", "LLM_INSUFFICIENT_BALANCE")]
    [InlineData(429, "{\"error\":{\"type\":\"insufficient_quota\",\"message\":\"The request was rejected\"}}", "LLM_QUOTA_EXCEEDED")]
    [InlineData(402, "{\"error\":{\"message\":\"Payment required\"}}", "LLM_PAYMENT_REQUIRED")]
    public async Task SendRawWithResolutionAsync_WhenBillingIsBlocked_ShouldRecordHealthFailure(int statusCode, string errorBody, string expectedCode)
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-quota-exhausted",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "platform-a",
            ActualPlatformName = "Provider A",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-a.example.com",
            ApiKey = "sk-a",
        };
        var http = new SequenceHttpClientFactory((statusCode, errorBody));
        var resolver = new TrackingModelResolver();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            RequiredLogicalModelPublicId = "image2",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an image",
                Images = [ImageInputTestData.DataUri()],
            },
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal(expectedCode, response.ErrorCode);
        Assert.Empty(resolver.UnavailableOfferingIds);
        Assert.Equal(["offering-quota-exhausted"], resolver.FailedOfferingIds);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenImageOfferingTimesOut_ShouldRecordHealthFailure()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-image2",
            LogicalModelPublicId = "image2",
            OfferingId = "offering-timeout",
            OfferingTargetKind = "model",
            ActualModel = "gpt-image-1",
            ActualPlatformId = "platform-timeout",
            ActualPlatformName = "Provider Timeout",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider-timeout.example.com",
            ApiKey = "sk-timeout",
        };
        var http = new SequenceHttpClientFactory((408, "{\"error\":{\"message\":\"request timed out\"}}"));
        var resolver = new TrackingModelResolver();
        var gateway = new LlmGateway(resolver, http, new TestLogger<LlmGateway>());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.vision::generation",
            ModelType = "generation",
            RequiredLogicalModelPublicId = "image2",
            CanonicalImageRequest = new GatewayCanonicalImageRequest
            {
                Prompt = "draw an image",
                Images = [ImageInputTestData.DataUri()],
            },
        }, resolution);

        Assert.False(response.Success);
        Assert.Empty(resolver.UnavailableOfferingIds);
        Assert.Equal(["offering-timeout"], resolver.FailedOfferingIds);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenRequiredLogicalModelIsLost_ShouldRejectLegacyFallback()
    {
        var legacyResolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DedicatedPool",
            ExpectedModel = "nanobanana-2",
            ActualModel = "openai/gpt-image-2",
            ActualPlatformId = "legacy-platform",
            ActualPlatformName = "Legacy Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://legacy.example.com/v1",
            ApiKey = "legacy-key",
            ModelGroupId = "legacy-pool",
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"url\":\"https://cdn.example.com/wrong.png\"}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "visual-agent.image.text2img::generation",
            ModelType = "generation",
            ExpectedModel = "nanobanana-2",
            RequiredLogicalModelPublicId = "nanobanana-2",
            RequestBody = new JsonObject { ["prompt"] = "draw a yellow circle" },
        }, legacyResolution);

        Assert.False(response.Success);
        Assert.Equal("LOGICAL_MODEL_RESOLUTION_MISMATCH", response.ErrorCode);
        Assert.Equal(409, response.StatusCode);
        Assert.Empty(http.RequestBodies);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenProviderIsNotOpenRouter_ShouldNotAddAppAttributionHeaders()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "Pinned",
            ActualModel = "deepseek-chat",
            ActualPlatformId = "deepseek",
            ActualPlatformName = "DeepSeek",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.deepseek.com",
            ApiKey = "sk-test",
        };
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}"));
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "product-agent.marketing-consult::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var headers = Assert.Single(http.RequestHeaders);
        Assert.False(headers.ContainsKey("HTTP-Referer"));
        Assert.False(headers.ContainsKey("X-OpenRouter-Title"));
        Assert.False(headers.ContainsKey("X-Title"));
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenMultipartImageArrayKeys_ShouldSendImageArrayFields()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "Pinned",
            ActualModel = "image-edit-model",
            ActualPlatformId = "platform-image",
            ActualPlatformName = "Image Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com",
            ApiKey = "sk-image",
            SupportsImageGeneration = true,
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"url\":\"https://cdn.example.com/edit.png\"}]}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), logWriter);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/v1/images/edits",
            IsMultipart = true,
            MultipartFields = new Dictionary<string, object>
            {
                ["prompt"] = "combine references",
            },
            MultipartFiles = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>
            {
                ["image[0]"] = ("first.png", ImageInputTestData.Create(), "image/png"),
                ["image[1]"] = ("second.jpg", ImageInputTestData.Create("image/jpeg"), "image/jpeg"),
            },
        }, resolution);

        Assert.True(response.Success);
        var body = Assert.Single(http.RequestBodies);
        var imageArrayCount = CountOccurrences(body, "name=image%5B%5D")
                              + CountOccurrences(body, "name=\"image[]\"")
                              + CountOccurrences(body, "name=image[]");
        Assert.True(imageArrayCount >= 2, body);
        Assert.DoesNotContain("image%5B0%5D", body);
        Assert.DoesNotContain("image%5B1%5D", body);
        Assert.DoesNotContain("name=\"image[0]\"", body);
        Assert.DoesNotContain("name=\"image[1]\"", body);
        var logBody = JsonNode.Parse(logWriter.Start!.RequestBodyRedacted)!.AsObject();
        Assert.Equal("multipart/form-data", logBody["content_type"]!.GetValue<string>());
        Assert.EndsWith("/v1/images/edits", logBody["endpoint_path"]!.GetValue<string>());
        Assert.Equal(2, logBody["file_count"]!.GetValue<int>());
        var loggedFiles = logBody["files"]!.AsArray();
        Assert.All(loggedFiles, file => Assert.Equal("image[]", file!["field"]!.GetValue<string>()));
        Assert.Equal(
            new[]
            {
                Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(ImageInputTestData.Create())).ToLowerInvariant(),
                Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(ImageInputTestData.Create("image/jpeg"))).ToLowerInvariant(),
            },
            loggedFiles.Select(file => file!["sha256"]!.GetValue<string>()).ToArray());
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenMultipartHasElevenImages_ShouldPreserveRequestOrderInLog()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "Pinned",
            ActualModel = "image-edit-model",
            ActualPlatformId = "platform-image",
            ActualPlatformName = "Image Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com",
            ApiKey = "sk-image",
            SupportsImageGeneration = true,
        };
        var http = new SequenceHttpClientFactory((200, "{\"data\":[{\"url\":\"https://cdn.example.com/edit.png\"}]}"));
        var logWriter = new CapturingLogWriter();
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), logWriter);
        var imageContents = Enumerable.Range(0, 11)
            .Select(index => ImageInputTestData.Create(seed: (byte)index))
            .ToArray();
        var multipartFiles = imageContents
            .Select((content, index) => new KeyValuePair<string, (string FileName, byte[] Content, string MimeType)>(
                $"image[{index}]",
                ($"image-{index}.png", content, "image/png")))
            .ToDictionary(item => item.Key, item => item.Value);

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/v1/images/edits",
            IsMultipart = true,
            MultipartFields = new Dictionary<string, object> { ["prompt"] = "combine references" },
            MultipartFiles = multipartFiles,
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var logBody = JsonNode.Parse(logWriter.Start!.RequestBodyRedacted)!.AsObject();
        var loggedHashes = logBody["files"]!.AsArray()
            .Select(file => file!["sha256"]!.GetValue<string>())
            .ToArray();
        var expectedHashes = imageContents
            .Select(content => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(content)).ToLowerInvariant())
            .ToArray();
        Assert.Equal(expectedHashes, loggedHashes);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenResolutionProtocolDiffersFromPlatform_ShouldUseProtocolAdapter()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "Pinned",
            ActualModel = "claude-opus-via-compatible-platform",
            ActualPlatformId = "mixed-platform",
            ActualPlatformName = "Mixed Platform",
            PlatformType = "openai",
            Protocol = "claude",
            ApiUrl = "https://provider.example.com",
            ApiKey = "sk-claude",
        };
        var http = new SequenceHttpClientFactory((200, "{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}"));
        var gateway = new LlmGateway(new InMemoryModelResolver(), http, new TestLogger<LlmGateway>(), new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["content"] = "hi"
                    }
                },
                ["max_tokens"] = 8,
            }
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        var uri = Assert.Single(http.RequestUris);
        Assert.Equal("https://provider.example.com/v1/messages", uri);
        var body = Assert.Single(http.RequestBodies);
        Assert.Contains("\"model\":\"claude-opus-via-compatible-platform\"", body);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenOfferingDefinesEndpointPath_ShouldOverrideProtocolDefault()
    {
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "LogicalModel",
            LogicalModelId = "logical-chat",
            LogicalModelPublicId = "chat-pro",
            OfferingId = "offering-compatible",
            OfferingTargetKind = "model",
            OfferingEndpointPath = "/api/v2/inference",
            ActualModel = "upstream-chat-pro",
            ActualPlatformId = "compatible-platform",
            ActualPlatformName = "Compatible Provider",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://provider.example.com",
            ApiKey = "sk-test",
        };
        var http = new SequenceHttpClientFactory((200, "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}"));
        var gateway = new LlmGateway(
            new InMemoryModelResolver(),
            http,
            new TestLogger<LlmGateway>(),
            new CapturingLogWriter());

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            }
        }, resolution);

        Assert.True(response.Success, response.ErrorMessage);
        Assert.Equal("https://provider.example.com/api/v2/inference", Assert.Single(http.RequestUris));
        Assert.Equal("offering-compatible", response.Resolution?.OfferingId);
    }

    [Fact]
    public async Task StreamAsync_WhenStrictRequireToolsAndCapabilityUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        await foreach (var chunk in gateway.StreamAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["tools"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject { ["name"] = "get_weather" }
                    }
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }))
        {
            Assert.Equal(GatewayChunkType.Error, chunk.Type);
            Assert.Contains("strict-require", chunk.Error);
            return;
        }

        Assert.Fail("strict-require tools unknown 应在发 HTTP 前返回错误 chunk");
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireImageGenerationUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("generation");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::generation",
            ModelType = "generation",
            EndpointPath = "/v1/images/generations",
            RequestBody = new JsonObject { ["prompt"] = "test image" },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("IMAGE_GENERATION_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireStructuredOutputUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/v1/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["response_format"] = new JsonObject
                {
                    ["type"] = "json_schema",
                    ["json_schema"] = new JsonObject
                    {
                        ["name"] = "answer",
                        ["schema"] = new JsonObject { ["type"] = "object" }
                    }
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("STRUCTURED_OUTPUT_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireTopLogprobsUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/v1/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["top_logprobs"] = 2
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("LOGPROBS_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireParallelToolCallsUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/v1/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["parallel_tool_calls"] = true
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("PARALLEL_TOOL_CALLS_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireParameterUnknown_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/v1/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["seed"] = 1234
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require"
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("PARAMETER_UNVERIFIED", response.ErrorCode);
    }

    [Fact]
    public async Task SendAsync_WhenStrictRequireHasDroppedParameters_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require",
                DroppedParameters = new List<string> { "parallel_tool_calls" }
            }
        });

        Assert.False(response.Success);
        Assert.Equal("DROPPED_PARAMETERS_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public async Task SendRawWithResolutionAsync_WhenStrictRequireHasDroppedParameters_ShouldFailBeforeHttp()
    {
        var gateway = CreateCapabilityGateGateway("chat");
        var resolution = new GatewayModelResolution
        {
            Success = true,
            ActualModel = "capability-model",
            ActualPlatformId = "capability-platform",
            ActualPlatformName = "Capability Platform",
            PlatformType = "openai",
            Protocol = "openai",
            ApiUrl = "https://api.example.com",
            ApiKey = "sk-test-key",
            ResolutionType = "DirectModel"
        };

        var response = await gateway.SendRawWithResolutionAsync(new GatewayRawRequest
        {
            AppCallerCode = "prd-agent-web.lab::chat",
            ModelType = "chat",
            EndpointPath = "/v1/chat/completions",
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                }
            },
            Context = new GatewayRequestContext
            {
                ParameterPolicy = "strict-require",
                DroppedParameters = new List<string> { "parallel_tool_calls" }
            }
        }, resolution);

        Assert.False(response.Success);
        Assert.Equal("DROPPED_PARAMETERS_UNSUPPORTED", response.ErrorCode);
    }

    [Fact]
    public void OpenAIAdapter_ParseStreamChunk_ToolCallsDelta_EmitsToolCallChunk()
    {
        var adapter = new OpenAIGatewayAdapter();
        var sse = """
        {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"ci"}}]}}]}
        """;

        var chunk = adapter.ParseStreamChunk(sse);

        Assert.NotNull(chunk);
        Assert.Equal(GatewayChunkType.ToolCall, chunk!.Type);
        Assert.NotNull(chunk.ToolCallDelta);
        Assert.Single(chunk.ToolCallDelta!);
    }

    [Fact]
    public void OpenAIAdapter_ParseStreamChunk_PlainText_StillText()
    {
        // 纯文本块不得被 tool_calls 子串判断误伤
        var adapter = new OpenAIGatewayAdapter();
        var sse = """{"choices":[{"delta":{"content":"你好"}}]}""";
        var chunk = adapter.ParseStreamChunk(sse);
        Assert.NotNull(chunk);
        Assert.Equal(GatewayChunkType.Text, chunk!.Type);
        Assert.Equal("你好", chunk.Content);
    }

    [Fact]
    public void ClaudeAdapter_ParseStreamChunk_ToolUseStart_EmitsToolCallChunk()
    {
        var adapter = new ClaudeGatewayAdapter();
        var sse = """
        {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}
        """;

        var chunk = adapter.ParseStreamChunk(sse);

        Assert.NotNull(chunk);
        Assert.Equal(GatewayChunkType.ToolCall, chunk!.Type);
        Assert.NotNull(chunk.ToolCallDelta);
        var call = Assert.IsType<JsonObject>(Assert.Single(chunk.ToolCallDelta!));
        Assert.Equal(1, (int?)call["index"]);
        Assert.Equal("toolu_1", (string?)call["id"]);
        var fn = Assert.IsType<JsonObject>(call["function"]);
        Assert.Equal("get_weather", (string?)fn["name"]);
        Assert.Equal("", (string?)fn["arguments"]);
    }

    [Fact]
    public void ClaudeAdapter_ParseStreamChunk_InputJsonDelta_EmitsArgumentsDelta()
    {
        var adapter = new ClaudeGatewayAdapter();
        var sse = """
        {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"city\":\"上海\"}"}}
        """;

        var chunk = adapter.ParseStreamChunk(sse);

        Assert.NotNull(chunk);
        Assert.Equal(GatewayChunkType.ToolCall, chunk!.Type);
        Assert.NotNull(chunk.ToolCallDelta);
        var call = Assert.IsType<JsonObject>(Assert.Single(chunk.ToolCallDelta!));
        Assert.Equal(1, (int?)call["index"]);
        var fn = Assert.IsType<JsonObject>(call["function"]);
        Assert.Equal("{\"city\":\"上海\"}", (string?)fn["arguments"]);
    }

    // 守护流式函数调用增量「按 index 合并」（日志可视化用）：首个 delta 带 id/name，
    // 后续 delta 只追加 function.arguments 片段 → 合并成一条完整 tool_call。
    // AccumulateToolCallDeltas / BuildAccumulatedToolCalls 为 LlmGateway 私有静态，走反射。
    [Fact]
    public void StreamToolCallDeltas_MergedByIndex_IntoOneCompleteCall()
    {
        var accumType = typeof(Dictionary<int, JsonObject>);
        var accum = Activator.CreateInstance(accumType)!;

        var accumulate = typeof(LlmGateway).GetMethod(
            "AccumulateToolCallDeltas",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        var build = typeof(LlmGateway).GetMethod(
            "BuildAccumulatedToolCalls",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Assert.NotNull(accumulate);
        Assert.NotNull(build);

        var delta1 = new JsonArray
        {
            new JsonObject
            {
                ["index"] = 0,
                ["id"] = "call_1",
                ["type"] = "function",
                ["function"] = new JsonObject { ["name"] = "get_weather", ["arguments"] = "{\"ci" }
            }
        };
        var delta2 = new JsonArray
        {
            new JsonObject
            {
                ["index"] = 0,
                ["function"] = new JsonObject { ["arguments"] = "ty\":\"上海\"}" }
            }
        };

        accumulate!.Invoke(null, new object[] { accum, delta1 });
        accumulate!.Invoke(null, new object[] { accum, delta2 });
        var merged = build!.Invoke(null, new object[] { accum }) as JsonArray;

        Assert.NotNull(merged);
        Assert.Single(merged!);                                       // 两个 delta 合并成一条
        var c = Assert.IsType<JsonObject>(merged![0]);
        Assert.Equal("call_1", (string?)c["id"]);
        var fn = Assert.IsType<JsonObject>(c["function"]);
        Assert.Equal("get_weather", (string?)fn["name"]);
        // arguments 片段拼接后是合法 JSON
        var parsed = JsonNode.Parse((string)fn["arguments"]!);
        Assert.Equal("上海", (string?)parsed!["city"]);
    }

    #endregion

    #region Helper Methods

    [Fact]
    public async Task SendAsync_Gpt56ChatCompletions_NormalizesLegacyParameters()
    {
        var http = new SequenceHttpClientFactory();
        var gateway = CreateGatewayForModel("gpt-5.6-sol", http);

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.Admin.Lab.Chat,
            ModelType = ModelTypes.Chat,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["max_tokens"] = 128,
                ["tools"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject { ["name"] = "lookup" }
                    }
                }
            }
        });

        Assert.True(response.Success);
        var body = JsonNode.Parse(Assert.Single(http.RequestBodies))!.AsObject();
        Assert.Equal("gpt-5.6-sol", (string?)body["model"]);
        Assert.Equal("none", (string?)body["reasoning_effort"]);
        Assert.Equal(128, (int?)body["max_completion_tokens"]);
        Assert.False(body.ContainsKey("max_tokens"));
    }

    [Fact]
    public async Task SendAsync_Gpt56ToolsWithReasoning_FailsBeforeHttp()
    {
        var http = new SequenceHttpClientFactory();
        var gateway = CreateGatewayForModel("gpt-5.6-terra", http);

        var response = await gateway.SendAsync(new GatewayRequest
        {
            AppCallerCode = AppCallerRegistry.Admin.Lab.Chat,
            ModelType = ModelTypes.Chat,
            RequestBody = new JsonObject
            {
                ["messages"] = new JsonArray
                {
                    new JsonObject { ["role"] = "user", ["content"] = "hi" }
                },
                ["reasoning_effort"] = "low",
                ["tools"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["type"] = "function",
                        ["function"] = new JsonObject { ["name"] = "lookup" }
                    }
                }
            }
        });

        Assert.False(response.Success);
        Assert.Equal("GPT56_TOOLS_REQUIRE_REASONING_NONE", response.ErrorCode);
        Assert.Empty(http.RequestBodies);
    }

    private static LlmGateway CreateCapabilityGateGateway(string modelType, params LLMModelCapability[] capabilities)
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "capability-platform",
                Name = "Capability Platform",
                PlatformType = "openai",
                ApiUrl = "https://api.example.com",
                Enabled = true
            }, "sk-test-key")
            .WithModelGroup(new ModelGroup
            {
                Id = "capability-pool",
                Name = "Capability Pool",
                Code = "capability-pool",
                ModelType = modelType,
                IsDefaultForType = true,
                Priority = 0,
                Models = new List<ModelGroupItem>
                {
                    new()
                    {
                        PlatformId = "capability-platform",
                        ModelId = "capability-model",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy,
                        Capabilities = capabilities.ToList()
                    }
                }
            });

        return new LlmGateway(resolver, new TestHttpClientFactory(), new TestLogger<LlmGateway>());
    }

    private static LlmGateway CreateGatewayForModel(
        string modelId,
        IHttpClientFactory httpClientFactory,
        ILlmRequestLogWriter? logWriter = null)
    {
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "openai-platform",
                Name = "OpenAI",
                PlatformType = "openai",
                ApiUrl = "https://api.openai.com",
                Enabled = true
            }, "sk-test-key")
            .WithModelGroup(new ModelGroup
            {
                Id = "gpt-5-6-pool",
                Name = "GPT-5.6 Pool",
                Code = "gpt-5-6-pool",
                ModelType = ModelTypes.Chat,
                IsDefaultForType = true,
                Priority = 0,
                Models = new List<ModelGroupItem>
                {
                    new()
                    {
                        PlatformId = "openai-platform",
                        ModelId = modelId,
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                }
            });

        return new LlmGateway(resolver, httpClientFactory, new TestLogger<LlmGateway>(), logWriter);
    }

    private static LlmGateway CreateTestGateway()
    {
        // 创建一个用于测试的 Gateway 实例
        // 使用 InMemoryModelResolver 避免外部依赖
        var resolver = new InMemoryModelResolver()
            .WithPlatform(new LLMPlatform
            {
                Id = "test-platform",
                Name = "Test Platform",
                PlatformType = "openai",
                ApiUrl = "https://api.example.com",
                Enabled = true
            }, "sk-test-key")
            .WithModelGroup(new ModelGroup
            {
                Id = "test-pool",
                Name = "Test Pool",
                Code = "test-pool",
                ModelType = "chat",
                IsDefaultForType = true,
                Priority = 0,
                Models = new List<ModelGroupItem>
                {
                    new()
                    {
                        PlatformId = "test-platform",
                        ModelId = "gpt-4o",
                        Priority = 0,
                        HealthStatus = ModelHealthStatus.Healthy
                    }
                }
            });

        var httpClientFactory = new TestHttpClientFactory();
        var logger = new TestLogger<LlmGateway>();

        return new LlmGateway(resolver, httpClientFactory, logger);
    }

    #endregion

    private static int CountOccurrences(string text, string value)
    {
        if (string.IsNullOrEmpty(value))
            return 0;
        return text.Split(value, StringSplitOptions.None).Length - 1;
    }
}

#region Test Helpers

internal class TestHttpClientFactory : IHttpClientFactory
{
    public HttpClient CreateClient(string name) => new();
}

internal sealed class SequenceHttpClientFactory : IHttpClientFactory
{
    private readonly Queue<(int StatusCode, string Body)> _responses;
    public List<string> RequestBodies { get; } = new();
    public List<string> RequestUris { get; } = new();
    public List<IReadOnlyDictionary<string, string[]>> RequestHeaders { get; } = new();
    public Queue<Dictionary<string, string>> ResponseHeaders { get; } = new();

    public SequenceHttpClientFactory(params (int StatusCode, string Body)[] responses)
    {
        _responses = new Queue<(int StatusCode, string Body)>(responses);
    }

    public HttpClient CreateClient(string name) => new(new SequenceHttpMessageHandler(_responses, RequestBodies, RequestUris, RequestHeaders, ResponseHeaders));
}

internal sealed class TrackingModelResolver : IModelResolver
{
    public List<string> SuccessfulOfferingIds { get; } = [];
    public List<string> UnavailableOfferingIds { get; } = [];
    public List<string> FailedOfferingIds { get; } = [];

    public Task<ModelResolutionResult> ResolveAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
        => Task.FromResult(ModelResolutionResult.NotFound(
            expectedModel,
            "测试不执行解析",
            GatewayRouteFailure.RouteConfigIncompatible,
            "test-double",
            appCallerCode));

    public Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
        string appCallerCode,
        string modelType,
        CancellationToken ct = default)
        => Task.FromResult(new List<AvailableModelPool>());

    public Task RecordSuccessAsync(ModelResolutionResult resolution, CancellationToken ct = default)
    {
        if (!string.IsNullOrWhiteSpace(resolution.OfferingId))
            SuccessfulOfferingIds.Add(resolution.OfferingId);
        return Task.CompletedTask;
    }

    public Task RecordFailureAsync(ModelResolutionResult resolution, CancellationToken ct = default)
    {
        if (!string.IsNullOrWhiteSpace(resolution.OfferingId))
            FailedOfferingIds.Add(resolution.OfferingId);
        return Task.CompletedTask;
    }

    public Task RecordUnavailableAsync(ModelResolutionResult resolution, CancellationToken ct = default)
    {
        if (!string.IsNullOrWhiteSpace(resolution.OfferingId))
            UnavailableOfferingIds.Add(resolution.OfferingId);
        return Task.CompletedTask;
    }
}

internal sealed class SequenceHttpMessageHandler(
    Queue<(int StatusCode, string Body)> responses,
    List<string> requestBodies,
    List<string> requestUris,
    List<IReadOnlyDictionary<string, string[]>> requestHeaders,
    Queue<Dictionary<string, string>>? responseHeaders = null) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content?.ReadAsStringAsync(cancellationToken).GetAwaiter().GetResult() ?? "";
        requestBodies.Add(body);
        requestUris.Add(request.RequestUri?.ToString() ?? string.Empty);
        requestHeaders.Add(request.Headers.ToDictionary(
            header => header.Key,
            header => header.Value.ToArray(),
            StringComparer.OrdinalIgnoreCase));
        var next = responses.Count > 0
            ? responses.Dequeue()
            : (200, "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}");
        var content = new StringContent(next.Item2, System.Text.Encoding.UTF8);
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
        var response = new HttpResponseMessage((System.Net.HttpStatusCode)next.Item1)
        {
            Content = content
        };
        if (responseHeaders?.Count > 0)
            foreach (var header in responseHeaders.Dequeue())
                response.Headers.TryAddWithoutValidation(header.Key, header.Value);
        return Task.FromResult(response);
    }
}

internal sealed class TerminalThenBlockingHttpClientFactory(string body, Action onWaitingForUsage) : IHttpClientFactory
{
    public HttpClient CreateClient(string name) => new(new TerminalThenBlockingHttpMessageHandler(body, onWaitingForUsage));
}

internal sealed class DelayedTailHttpClientFactory(
    string head,
    string tail,
    TimeSpan delay) : IHttpClientFactory
{
    public string RequestBody { get; private set; } = string.Empty;

    public HttpClient CreateClient(string name) => new(new DelayedTailHttpMessageHandler(
        head,
        tail,
        delay,
        body => RequestBody = body));
}

internal sealed class DelayedTailHttpMessageHandler(
    string head,
    string tail,
    TimeSpan delay,
    Action<string> captureRequestBody) : HttpMessageHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request,
        CancellationToken cancellationToken)
    {
        captureRequestBody(await request.Content!.ReadAsStringAsync(cancellationToken));
        var content = new StreamContent(new DelayedTailStream(head, tail, delay));
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("text/event-stream");
        return new HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = content };
    }
}

internal sealed class DelayedTailStream(
    string head,
    string tail,
    TimeSpan delay) : Stream
{
    private readonly byte[] _head = System.Text.Encoding.UTF8.GetBytes(head);
    private readonly byte[] _tail = System.Text.Encoding.UTF8.GetBytes(tail);
    private int _headPosition;
    private int _tailPosition;
    private bool _delayCompleted;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => _head.Length + _tail.Length;
    public override long Position { get => _headPosition + _tailPosition; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override async ValueTask<int> ReadAsync(
        Memory<byte> buffer,
        CancellationToken cancellationToken = default)
    {
        if (_headPosition < _head.Length)
        {
            var copied = Math.Min(buffer.Length, _head.Length - _headPosition);
            _head.AsMemory(_headPosition, copied).CopyTo(buffer);
            _headPosition += copied;
            return copied;
        }

        if (!_delayCompleted)
        {
            await Task.Delay(delay, cancellationToken);
            _delayCompleted = true;
        }

        if (_tailPosition >= _tail.Length) return 0;
        var tailCopied = Math.Min(buffer.Length, _tail.Length - _tailPosition);
        _tail.AsMemory(_tailPosition, tailCopied).CopyTo(buffer);
        _tailPosition += tailCopied;
        return tailCopied;
    }
}

internal sealed class TerminalThenBlockingHttpMessageHandler(string body, Action onWaitingForUsage) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var content = new StreamContent(new TerminalThenBlockingStream(body, onWaitingForUsage));
        content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("text/event-stream");
        return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = content });
    }
}

internal sealed class ThrowingHttpClientFactory : IHttpClientFactory
{
    public HttpClient CreateClient(string name) => new(new ThrowingHttpMessageHandler());
}

internal sealed class ThrowingHttpMessageHandler : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        => throw new HttpRequestException("provider connection reset");
}

internal sealed class TerminalThenBlockingStream(string body, Action onWaitingForUsage) : Stream
{
    private readonly byte[] _bytes = System.Text.Encoding.UTF8.GetBytes(body);
    private readonly byte[] _heartbeat = System.Text.Encoding.UTF8.GetBytes(": keepalive\n");
    private int _position;
    private bool _waitingForUsage;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => _position; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override int Read(byte[] buffer, int offset, int count)
    {
        if (_position >= _bytes.Length) return 0;
        var copied = Math.Min(count, _bytes.Length - _position);
        Array.Copy(_bytes, _position, buffer, offset, copied);
        _position += copied;
        return copied;
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        if (_position < _bytes.Length)
        {
            var copied = Math.Min(buffer.Length, _bytes.Length - _position);
            _bytes.AsMemory(_position, copied).CopyTo(buffer);
            _position += copied;
            return copied;
        }

        if (!_waitingForUsage)
        {
            _waitingForUsage = true;
            onWaitingForUsage();
        }
        await Task.Delay(TimeSpan.FromMilliseconds(10), cancellationToken);
        var heartbeatCopied = Math.Min(buffer.Length, _heartbeat.Length);
        _heartbeat.AsMemory(0, heartbeatCopied).CopyTo(buffer);
        return heartbeatCopied;
    }
}

internal sealed class CapturingLogWriter : ILlmRequestLogWriter
{
    public LlmLogStart? Start { get; private set; }
    public LlmLogDone? Done { get; private set; }
    public int DoneCount { get; private set; }
    public string? Error { get; private set; }

    public Task<string?> StartAsync(LlmLogStart start, CancellationToken ct = default)
    {
        Start = start;
        return Task.FromResult<string?>("test-log-id");
    }

    public void MarkFirstByte(string logId, DateTime at)
    {
    }

    public void MarkDone(string logId, LlmLogDone done)
    {
        DoneCount++;
        Done = done;
    }

    public void MarkError(string logId, string error, int? statusCode = null)
    {
        Error = error;
    }
}

internal class TestLogger<T> : Microsoft.Extensions.Logging.ILogger<T>
{
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => false;
    public void Log<TState>(
        Microsoft.Extensions.Logging.LogLevel logLevel,
        Microsoft.Extensions.Logging.EventId eventId,
        TState state,
        Exception? exception,
        Func<TState, Exception?, string> formatter)
    { }
}

#endregion
