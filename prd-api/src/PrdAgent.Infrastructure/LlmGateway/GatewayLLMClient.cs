using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;

namespace PrdAgent.Infrastructure.LlmGateway;

/// <summary>
/// 基于 Gateway 的 LLM 客户端
/// 实现 ILLMClient 接口，内部通过 ILlmGateway 发送所有请求
/// 这确保所有 LLM 调用都经过 Gateway 统一管理
/// </summary>
public class GatewayLLMClient : ILLMClient
{
    private readonly ILlmGateway _gateway;
    private readonly ILLMRequestContextAccessor? _contextAccessor;
    private readonly string _appCallerCode;
    private readonly string _modelType;
    private readonly string? _platformId;
    private readonly string? _platformName;
    private readonly string? _expectedModel;
    private readonly string? _pinnedPlatformId;
    private readonly string? _pinnedModelId;
    private readonly bool _enablePromptCache;
    private readonly int _maxTokens;
    private readonly double _temperature;
    private readonly bool _includeThinking;

    /// <summary>
    /// 创建基于 Gateway 的 LLM 客户端
    /// </summary>
    public GatewayLLMClient(
        ILlmGateway gateway,
        string appCallerCode,
        string modelType,
        string? platformId = null,
        string? platformName = null,
        bool enablePromptCache = true,
        int maxTokens = 4096,
        double temperature = 0.2,
        bool includeThinking = false,
        ILLMRequestContextAccessor? contextAccessor = null,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null)
    {
        _gateway = gateway;
        _appCallerCode = appCallerCode;
        _modelType = modelType;
        _platformId = platformId;
        _platformName = platformName;
        _enablePromptCache = enablePromptCache;
        _maxTokens = maxTokens;
        _temperature = temperature;
        _includeThinking = includeThinking;
        _contextAccessor = contextAccessor;
        _expectedModel = expectedModel;
        _pinnedPlatformId = pinnedPlatformId;
        _pinnedModelId = pinnedModelId;
    }

    /// <summary>AppCallerCode（用于测试断言）</summary>
    public string AppCallerCode => _appCallerCode;

    /// <summary>ModelType（用于测试断言）</summary>
    public string ModelType => _modelType;

    /// <summary>MaxTokens（用于测试断言）</summary>
    public int MaxTokens => _maxTokens;

    /// <summary>Temperature（用于测试断言）</summary>
    public double Temperature => _temperature;

    /// <summary>EnablePromptCache（用于测试断言）</summary>
    public bool EnablePromptCache => _enablePromptCache;

    /// <summary>IncludeThinking（用于测试断言）</summary>
    public bool IncludeThinking => _includeThinking;

    /// <inheritdoc />
    public string Provider => "Gateway";

    /// <inheritdoc />
    public IAsyncEnumerable<LLMStreamChunk> StreamGenerateAsync(
        string systemPrompt,
        List<LLMMessage> messages,
        CancellationToken cancellationToken = default)
    {
        return StreamGenerateAsync(systemPrompt, messages, _enablePromptCache, cancellationToken);
    }

    /// <inheritdoc />
    public async IAsyncEnumerable<LLMStreamChunk> StreamGenerateAsync(
        string systemPrompt,
        List<LLMMessage> messages,
        bool enablePromptCache,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        var requestBody = BuildRequestBody(systemPrompt, messages);

        var scopeCtx = _contextAccessor?.Current;

        var request = new GatewayRequest
        {
            AppCallerCode = _appCallerCode,
            ModelType = _modelType,
            ExpectedModel = _expectedModel,
            PinnedPlatformId = _pinnedPlatformId,
            PinnedModelId = _pinnedModelId,
            RequestBody = requestBody,
            EnablePromptCache = enablePromptCache,
            IncludeThinking = _includeThinking,
            TimeoutSeconds = 120,
            Context = new GatewayRequestContext
            {
                TenantId = scopeCtx?.TenantId,
                TeamId = scopeCtx?.TeamId,
                ServiceKeyId = scopeCtx?.ServiceKeyId,
                ClientCode = scopeCtx?.ClientCode,
                Environment = scopeCtx?.Environment,
                ServiceKeyPrefix = scopeCtx?.ServiceKeyPrefix,
                RequestId = scopeCtx?.RequestId,
                SessionId = scopeCtx?.SessionId,
                GroupId = scopeCtx?.GroupId,
                RunId = scopeCtx?.RunId,
                LogicalRequestId = scopeCtx?.LogicalRequestId,
                ProviderTaskId = scopeCtx?.ProviderTaskId,
                UserId = scopeCtx?.UserId,
                TaskPermitId = scopeCtx?.TaskPermitId,
                TaskLeaseRunId = scopeCtx?.TaskLeaseRunId,
                TaskLeaseOwnerHash = scopeCtx?.TaskLeaseOwnerHash,
                TaskLeaseFence = scopeCtx?.TaskLeaseFence,
                ExecutionOrigin = scopeCtx?.ExecutionOrigin,
                TriggerCredentialId = scopeCtx?.TriggerCredentialId,
                TriggerActorUserId = scopeCtx?.TriggerActorUserId,
                SourceDeployment = scopeCtx?.SourceDeployment,
                SourceTask = scopeCtx?.SourceTask,
                SourceSystem = scopeCtx?.SourceSystem,
                ViewRole = scopeCtx?.ViewRole,
                DocumentChars = scopeCtx?.DocumentChars,
                DocumentHash = scopeCtx?.DocumentHash,
                QuestionText = messages.LastOrDefault(m => m.Role == "user")?.Content,
                SystemPromptChars = systemPrompt?.Length,
                SystemPromptText = systemPrompt,
                // S2 观测标记：透传当前作用域的传输标记；serving 端 client-stream 场景下作用域已由
                // OpenContextScope 注入 "http"，据此如实标注。
                GatewayTransport = scopeCtx?.GatewayTransport,
                IsHealthProbe = scopeCtx?.IsHealthProbe,
            }
        };

        await foreach (var chunk in _gateway.StreamAsync(request, cancellationToken))
        {
            if (chunk.Type == GatewayChunkType.Error)
            {
                yield return new LLMStreamChunk
                {
                    Type = "error",
                    ErrorMessage = chunk.Error ?? "Gateway 返回错误",
                    // 结构化原因跟着走：业务层据它判「配置问题」还是「暂时故障」，不猜文案
                    ErrorCode = chunk.ErrorCode,
                    Model = chunk.Resolution?.ActualModel,
                    Platform = chunk.Resolution?.ActualPlatformName ?? chunk.Resolution?.ActualPlatformId,
                    BillingAlerts = chunk.Resolution?.BillingAlerts ?? [],
                };
                yield break;
            }

            // 思考过程块：当 includeThinking 启用时传递给调用方
            if (chunk.Type == GatewayChunkType.Thinking)
            {
                if (_includeThinking && !string.IsNullOrEmpty(chunk.Content))
                {
                    yield return new LLMStreamChunk
                    {
                        Type = "thinking",
                        Content = chunk.Content
                    };
                }
                continue;
            }

            if (chunk.Type == GatewayChunkType.Start)
            {
                yield return new LLMStreamChunk
                {
                    Type = "start",
                    RouteReceipt = _appCallerCode == PrdAgent.Core.Models.AppCallerRegistry.LiteraryAgent.Content.Chat
                        && chunk.Resolution is { Success: true, HealthStatus: "Unavailable" or "Healthy" } r
                        && !string.IsNullOrWhiteSpace(r.OfferingId)
                        ? StreamRouteReceipt.Create(r.LogicalModelPublicId, r.ActualPlatformId, r.ActualModel,
                            r.HealthStatus == "Unavailable", r.IsFallback)
                        : null,
                    Model = chunk.Resolution?.ActualModel,
                    Platform = chunk.Resolution?.ActualPlatformName ?? chunk.Resolution?.ActualPlatformId,
                    BillingAlerts = chunk.Resolution?.BillingAlerts ?? [],
                };
            }
            else if (chunk.Type == GatewayChunkType.Text && !string.IsNullOrEmpty(chunk.Content))
            {
                yield return new LLMStreamChunk
                {
                    Type = "delta",
                    Content = chunk.Content
                };
            }
            else if (chunk.Type == GatewayChunkType.Done)
            {
                yield return new LLMStreamChunk
                {
                    Type = "done",
                    InputTokens = chunk.TokenUsage?.InputTokens,
                    OutputTokens = chunk.TokenUsage?.OutputTokens,
                    CacheCreationInputTokens = chunk.TokenUsage?.CacheCreationInputTokens,
                    CacheReadInputTokens = chunk.TokenUsage?.CacheReadInputTokens
                };
            }
        }
    }

    /// <summary>
    /// 构建请求体
    /// </summary>
    private JsonObject BuildRequestBody(string systemPrompt, List<LLMMessage> messages)
    {
        var messagesArray = new JsonArray();

        // 添加系统提示
        if (!string.IsNullOrWhiteSpace(systemPrompt))
        {
            messagesArray.Add(new JsonObject
            {
                ["role"] = "system",
                ["content"] = systemPrompt
            });
        }

        // 添加消息历史
        foreach (var msg in messages)
        {
            var msgObj = new JsonObject
            {
                ["role"] = msg.Role
            };

            // 处理附件（图片/文档）
            if (msg.Attachments?.Count > 0)
            {
                var contentArray = new JsonArray();

                // 添加文本
                if (!string.IsNullOrEmpty(msg.Content))
                {
                    contentArray.Add(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = msg.Content
                    });
                }

                // 添加图片附件
                foreach (var attachment in msg.Attachments.Where(a => a.Type == "image"))
                {
                    // 优先使用 Url；若为空则用 Base64Data 构造 data URI
                    var imageUrl = attachment.Url;
                    if (string.IsNullOrWhiteSpace(imageUrl) && !string.IsNullOrWhiteSpace(attachment.Base64Data))
                    {
                        var mime = string.IsNullOrWhiteSpace(attachment.MimeType) ? "image/png" : attachment.MimeType;
                        imageUrl = $"data:{mime};base64,{attachment.Base64Data}";
                    }

                    contentArray.Add(new JsonObject
                    {
                        ["type"] = "image_url",
                        ["image_url"] = new JsonObject
                        {
                            ["url"] = imageUrl ?? string.Empty,
                            // 识图保真：默认 "high"，避免上游默认 "auto" 把小目标/远处文字识别降级。
                            // 调用方可在 LLMAttachment.Detail 显式传 "low"/"auto" 覆盖（如帧抽取大批量场景）。
                            ["detail"] = string.IsNullOrWhiteSpace(attachment.Detail) ? "high" : attachment.Detail
                        }
                    });
                }

                msgObj["content"] = contentArray;
            }
            else
            {
                msgObj["content"] = msg.Content;
            }

            messagesArray.Add(msgObj);
        }

        return new JsonObject
        {
            ["messages"] = messagesArray,
            ["max_tokens"] = _maxTokens,
            ["temperature"] = _temperature
        };
    }
}
