using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.ModelPool;
using PrdAgent.Infrastructure.Services.AssetStorage;
using CoreGateway = PrdAgent.Core.Interfaces.LlmGateway;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Security;
using PrdAgent.GatewayTransport;

namespace PrdAgent.Infrastructure.LlmGateway;

/// <summary>
/// 跨进程 LLM Gateway 客户端 —— MAP 唯一的模型调用通道，远程调用独立部署的
/// PrdAgent.LlmGateway serving 服务（/gw/v1/*）。
///
/// 物理隔离设计见 doc/design.platform.llm-gateway.physical-isolation.md。
///
/// JSON 口径与 serving 端严格对齐：PascalCase（PropertyNamingPolicy = null）。
/// </summary>
public sealed class HttpLlmGatewayClient
    : PrdAgent.Core.LlmGateway.ILogicalModelGateway, CoreGateway.ILlmGateway
{
    private readonly IHttpClientFactory _httpFactory;
    private readonly ILogger<HttpLlmGatewayClient> _logger;
    private readonly PrdAgent.Core.Interfaces.ILLMRequestContextAccessor? _ctxAccessor;
    private readonly IAssetStorage? _assetStorage;
    private readonly LlmGatewayDataContext? _gatewayData;
    private readonly IPoolFailoverNotifier? _failoverNotifier;
    private readonly ITaskExecutionAuthorizer? _taskAuthorizer;
    private readonly string _baseUrl;
    private readonly string _gatewayKey;
    private readonly int _failedMultipartHours;
    private readonly string _internalTenantId;

    /// <summary>
    /// 与 serving 端一致的序列化口径：PascalCase + 不写 null 字段。
    /// </summary>
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = null,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public HttpLlmGatewayClient(
        IHttpClientFactory httpFactory,
        IConfiguration config,
        ILogger<HttpLlmGatewayClient> logger,
        PrdAgent.Core.Interfaces.ILLMRequestContextAccessor? ctxAccessor = null,
        IAssetStorage? assetStorage = null,
        LlmGatewayDataContext? gatewayData = null,
        IPoolFailoverNotifier? failoverNotifier = null,
        ITaskExecutionAuthorizer? taskAuthorizer = null)
    {
        _httpFactory = httpFactory;
        _logger = logger;
        _ctxAccessor = ctxAccessor;
        _assetStorage = assetStorage;
        _gatewayData = gatewayData;
        _failoverNotifier = failoverNotifier;
        _taskAuthorizer = taskAuthorizer;
        // serving 服务的根地址（如 http://llmgw-serve:8091），去掉尾部斜杠避免拼接出双斜杠。
        _baseUrl = (config["LlmGateway:ServeBaseUrl"] ?? "http://llmgw-serve:8091").TrimEnd('/');
        // 共享密钥门（内部 M2M），与 serving 端 LlmGwServe:ApiKey 对齐。
        // 不回退到众所周知的占位 key：http 模式未显式配 LlmGwServe:ApiKey 时用空串，让 X-Gateway-Key 门
        // 直接 401 响亮失败，而非用可预测的共享密钥静默通过、削弱本 PR 新增的密钥门（Cursor Bugbot）。
        _gatewayKey = config["LlmGwServe:ApiKey"] ?? string.Empty;
        _failedMultipartHours = Math.Max(1, config.GetValue("LlmGateway:Retention:FailedMultipartHours", 72));
        _internalTenantId = config["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } tenantId
            ? tenantId
            : GatewayTenantDefaults.InternalTenantId;
    }

    /// <summary>传输超时下限；请求自带更长的预算（如生图最多 3600 秒）时按预算加余量放宽。</summary>
    internal static readonly TimeSpan DefaultTransportTimeout = TimeSpan.FromMinutes(10);

    /// <summary>
    /// 请求自身预算 + 60 秒余量，且不低于默认 10 分钟：serving 那一侧要先跑完自己的超时并返回结构化错误，
    /// MAP 这一跳不能比它先断开。
    /// </summary>
    internal static TimeSpan TransportTimeoutFor(int requestTimeoutSeconds)
    {
        var budget = TimeSpan.FromSeconds(Math.Max(0, requestTimeoutSeconds) + 60);
        return budget > DefaultTransportTimeout ? budget : DefaultTransportTimeout;
    }

    private HttpClient CreateHttp(bool infiniteTimeout, int? requestTimeoutSeconds = null)
    {
        var http = _httpFactory.CreateClient(AuthorizedGatewayRequest.HttpClientName);
        http.Timeout = infiniteTimeout
            ? Timeout.InfiniteTimeSpan
            : requestTimeoutSeconds is { } seconds ? TransportTimeoutFor(seconds) : DefaultTransportTimeout;
        http.DefaultRequestHeaders.Remove("X-Gateway-Key");
        http.DefaultRequestHeaders.Add("X-Gateway-Key", _gatewayKey);
        return http;
    }

    private static StringContent JsonBody<T>(T value)
        => new(JsonSerializer.Serialize(value, JsonOpts), Encoding.UTF8, "application/json");

    /// <summary>
    /// S2 观测：返回一份把 Context.GatewayTransport 打成 "http" 的请求副本（其余字段原样拷贝）。
    /// serving 端据此把该条日志标为 http 传输（跨进程）。
    /// </summary>
    private static GatewayRequest TagHttpTransport(GatewayRequest request)
        => new()
        {
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            ExpectedModel = request.ExpectedModel,
            PinnedPlatformId = request.PinnedPlatformId,
            PinnedModelId = request.PinnedModelId,
            RequestBody = request.RequestBody,
            RequestBodyRaw = request.RequestBodyRaw,
            Stream = request.Stream,
            EnablePromptCache = request.EnablePromptCache,
            TimeoutSeconds = request.TimeoutSeconds,
            IncludeThinking = request.IncludeThinking,
            ForwardAvailableThinking = request.ForwardAvailableThinking,
            Context = GatewayRequestContext.WithTransport(request.Context, GatewayTransports.Http),
        };

    public async Task<GatewayResponse> SendAsync(GatewayRequest request, CancellationToken ct = default)
    {
        request = TagHttpTransport(request);
        try
        {
            using var http = CreateHttp(infiniteTimeout: false, request.TimeoutSeconds);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/send");
            ApplyRoutingHeaders(req, request.AppCallerCode, request.Context);
            await AuthorizedGatewayRequest.PrepareAsync(req, _taskAuthorizer, request.AppCallerCode, request.Context, ct);
            req.Content = JsonBody(request);
            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            var structured = TryDeserializeGatewayResponse(body);
            if (structured is not null)
            {
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                    _failoverNotifier,
                    structured.ErrorCode,
                    structured.ErrorMessage,
                    structured.Resolution?.ActualPlatformName ?? structured.Resolution?.ActualPlatformId,
                    structured.Resolution?.ActualModel,
                    _logger,
                    structured.Resolution?.BillingAlerts);
                return structured;
            }
            if (!resp.IsSuccessStatusCode)
            {
                return GatewayResponse.Fail("GATEWAY_HTTP_ERROR",
                    $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}", (int)resp.StatusCode);
            }
            return GatewayResponse.Fail("GATEWAY_HTTP_ERROR", "serving 响应反序列化为空");
        }
        catch (TaskExecutionAdmissionException ex)
        {
            return GatewayResponse.Fail(ex.Code, ex.Message, ex.StatusCode);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] SendAsync 失败 base={Base}", _baseUrl);
            return GatewayResponse.Fail("GATEWAY_HTTP_ERROR", ex.Message);
        }
    }

    public async IAsyncEnumerable<GatewayStreamChunk> StreamAsync(
        GatewayRequest request,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        request = TagHttpTransport(request);
        using var http = CreateHttp(infiniteTimeout: true);
        using var reqMsg = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/stream");
        var dispatched = false;
        var terminal = false;
        HttpResponseMessage? resp = null;
        Stream? stream = null;
        StreamReader? reader = null;
        string? earlyError = null;
        string? earlyErrorCode = null;
        try
        {
            reqMsg.Headers.Remove("X-Gateway-Key");
            reqMsg.Headers.Add("X-Gateway-Key", _gatewayKey);
            ApplyRoutingHeaders(reqMsg, request.AppCallerCode, request.Context);
            await AuthorizedGatewayRequest.PrepareAsync(reqMsg, _taskAuthorizer, request.AppCallerCode, request.Context, ct);
            reqMsg.Content = JsonBody(request);

            ct.ThrowIfCancellationRequested();
            dispatched = true;
            resp = await http.SendAsync(reqMsg, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!resp.IsSuccessStatusCode)
            {
                var body = await resp.Content.ReadAsStringAsync(ct);
                earlyError = $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}";
            }
            else
            {
                stream = await resp.Content.ReadAsStreamAsync(ct);
                reader = new StreamReader(stream, Encoding.UTF8);
            }
        }
        catch (Exception) when (ct.IsCancellationRequested && request.AppCallerCode == AppCallerRegistry.ChatAgent.Conversation)
        {
            reader?.Dispose();
            stream?.Dispose();
            resp?.Dispose();
            if (dispatched) await CancelChatStreamAsync(http, reqMsg);
            throw new OperationCanceledException(ct);
        }
        catch (TaskExecutionAdmissionException ex)
        {
            earlyError = ex.Message;
            earlyErrorCode = ex.Code;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] StreamAsync 连接失败 base={Base}", _baseUrl);
            earlyError = ex.Message;
        }

        if (earlyError != null)
        {
            await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                _failoverNotifier,
                null,
                earlyError,
                null,
                request.PinnedModelId ?? request.ExpectedModel,
                _logger);
            reader?.Dispose();
            stream?.Dispose();
            resp?.Dispose();
            yield return GatewayStreamChunk.Fail(earlyError, earlyErrorCode);
            yield break;
        }

        // 逐行读取 SSE，遇到 "data: " 行反序列化为 GatewayStreamChunk。
        // 复用项目内 SseEventReader 的语义：每个 data 行是完整 JSON，[DONE] 终止。
        try
        {
            var sse = new SseEventReader(reader!);
            await foreach (var data in sse.ReadEventsAsync(ct))
            {
                GatewayStreamChunk? chunk;
                try
                {
                    chunk = JsonSerializer.Deserialize<GatewayStreamChunk>(data, JsonOpts);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "[HttpLlmGatewayClient] 流块反序列化失败，跳过");
                    continue;
                }
                if (chunk != null)
                {
                    terminal |= chunk.Type is GatewayChunkType.Done or GatewayChunkType.Error;
                    if (chunk.Type == GatewayChunkType.Error || chunk.Resolution?.BillingAlerts?.Count > 0)
                    {
                        await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                            _failoverNotifier,
                            chunk.ErrorCode,
                            chunk.Error,
                            chunk.Resolution?.ActualPlatformName ?? chunk.Resolution?.ActualPlatformId,
                            chunk.Resolution?.ActualModel ?? request.PinnedModelId ?? request.ExpectedModel,
                            _logger,
                            chunk.Resolution?.BillingAlerts);
                    }
                    yield return chunk;
                }
            }
        }
        finally
        {
            reader?.Dispose();
            stream?.Dispose();
            resp?.Dispose();
            // 前端断开只取消订阅。这里的 ct 属于后台轮次，只有主动停止或轮次终止才会触发。
            if (!terminal && ct.IsCancellationRequested) await CancelChatStreamAsync(http, reqMsg);
        }
    }

    private async Task CancelChatStreamAsync(HttpClient http, HttpRequestMessage stream)
    {
        using var cancel = AuthorizedGatewayRequest.CreateChatCancellation(stream);
        if (cancel is null) return;
        var requestId = cancel.Headers.GetValues("X-Request-Id").Single();
        try
        {
            // 原 token 已取消。给独立的控制请求一个短时限，不重发模型请求。
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            using var response = await http.SendAsync(cancel, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            if (response.StatusCode == System.Net.HttpStatusCode.Accepted)
                _logger.LogInformation("对话网关已接收停止指令 requestId={RequestId}", requestId);
            else if (response.StatusCode != System.Net.HttpStatusCode.NotFound)
                _logger.LogWarning("对话网关未接收停止指令 requestId={RequestId} status={Status}", requestId, (int)response.StatusCode);
        }
        catch (Exception ex)
        {
            // 避免控制请求的异常把用户主动停止变成模型失败。
            _logger.LogWarning(ex, "对话网关停止指令发送失败 requestId={RequestId}", requestId);
        }
    }

    public async Task<GatewayRawResponse> SendRawWithResolutionAsync(
        GatewayRawRequest request,
        GatewayModelResolution resolution,
        CancellationToken ct = default)
    {
        // compute-then-send（见 .claude/rules/compute-then-send.md）：调用方已锁定 resolution，
        // serving 端 /gw/v1/raw 会基于 ExpectedModel 重 Resolve（仅在服务端 rehydrate ApiKey）。
        //   - 若调用方的解析本身失败：直接短路返回，绝不让 serving 重新选一个"能用的"模型（防"选 A 给 B"）。
        //   - 逻辑模型必须继续携带稳定 PublicId，让 serving 在同一逻辑模型的 Offerings 内重新解析；
        //     禁止把第一次命中的真实上游名伪装成用户期望模型后掉回旧池。
        //   - 旧直连/模型池仍锁定 resolution.ActualModel。ApiKey 等敏感字段绝不随 request 过线。
        if (!resolution.Success)
        {
            return GatewayRawResponse.Fail(
                "RESOLUTION_FAILED",
                resolution.ErrorMessage ?? "调用方 resolution 已失败，http 模式不得重新选模型");
        }

        // 先核验任务，再落盘 multipart：没有许可的旧任务不能先消耗对象存储。
        var httpTaggedContext = GatewayRequestContext.WithTransport(request.Context, GatewayTransports.Http);
        using var authorizedMessage = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/raw");
        if (TaskExecutionContext.Current?.VideoReceipt is { } receipt)
        {
            if (!receipt.Matches(request, resolution))
                throw new TaskExecutionAdmissionException("TASK_VIDEO_RECEIPT_TARGET_DENIED", "核账只能查询原视频作业、模型与供应通道。");
            authorizedMessage.Options.Set(AuthorizedGatewayRequest.RawOperation, request);
        }
        ApplyRoutingHeaders(authorizedMessage, request.AppCallerCode, httpTaggedContext);
        try
        {
            await AuthorizedGatewayRequest.PrepareAsync(authorizedMessage, _taskAuthorizer, request.AppCallerCode, httpTaggedContext, ct);
        }
        catch (TaskExecutionAdmissionException ex)
        {
            return GatewayRawResponse.Fail(ex.Code, ex.Message, ex.StatusCode);
        }

        var multipartFileRefs = request.MultipartFileRefs;
        var hasInlineMultipartFiles = request.IsMultipart
            && request.MultipartFiles is { Count: > 0 }
            && (request.MultipartFileRefs is null || request.MultipartFileRefs.Count == 0);
        if (hasInlineMultipartFiles)
        {
            if (_assetStorage == null)
            {
                return GatewayRawResponse.Fail(
                    "MULTIPART_STORAGE_UNAVAILABLE",
                    "http 模式需要 IAssetStorage 将 multipart 文件转换为 MultipartFileRefs 后跨进程发送，但当前服务未注册对象存储。",
                    500);
            }

            try
            {
                multipartFileRefs = await UploadMultipartFileRefsAsync(
                    request.MultipartFiles!,
                    _assetStorage,
                    _gatewayData,
                    string.IsNullOrWhiteSpace(httpTaggedContext.TenantId) ? _internalTenantId : httpTaggedContext.TenantId,
                    request.Context?.RequestId ?? Guid.NewGuid().ToString("N"),
                    _failedMultipartHours,
                    ct);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[HttpLlmGatewayClient] multipart 文件上传对象存储失败 base={Base}", _baseUrl);
                return GatewayRawResponse.Fail("MULTIPART_UPLOAD_FAILED", ex.Message, 500);
            }
        }

        // S2 观测：把 Context.GatewayTransport 打成 "http"（跨进程 raw），serving 端据此标注日志传输通道。
        // 无论是否锁定 ExpectedModel 都重建一份副本以打标记；ActualModel 非空时同时锁定 ExpectedModel。
        // 严格模型池契约的第一次解析会把 ExpectedModel 清空，并把命中的池保存在
        // ModelGroupId。这里不能把实际 Provider 模型名再次作为 ExpectedModel 发送，
        // 否则 serving 会把 Provider 名当成池 ID 二次解析，导致图片等 raw 请求被误判为
        // “所选模型池不在 appCaller 允许范围内”。跨进程重解析必须保留池身份。
        var outboundExpectedModel = !string.IsNullOrWhiteSpace(resolution.LogicalModelPublicId)
            ? resolution.LogicalModelPublicId
            : string.Equals(resolution.ResolutionType, "GatewayRegistryPool", StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(resolution.ModelGroupId)
                ? resolution.ModelGroupId
                : string.IsNullOrWhiteSpace(resolution.ActualModel) ? request.ExpectedModel : resolution.ActualModel;
        var shouldPinResolvedPoolMember =
            string.Equals(resolution.ResolutionType, "GatewayRegistryPool", StringComparison.OrdinalIgnoreCase)
            && string.IsNullOrWhiteSpace(resolution.LogicalModelPublicId)
            && !string.IsNullOrWhiteSpace(resolution.ActualPlatformId)
            && !string.IsNullOrWhiteSpace(resolution.ActualModel);
        // GatewayRawRequest 是普通类（init-only 属性，非 record），用对象初始化器建副本。
        var outboundRequest = new GatewayRawRequest
        {
            CanonicalImageRequest = request.CanonicalImageRequest,
            RequiredLogicalModelPublicId = resolution.LogicalModelPublicId,
            // 首次提交保持为空，让 Serving 在同一逻辑模型内执行故障切换；
            // 只有异步轮询/下载显式携带时才锁定提交成功的 Offering。
            RequiredOfferingId = request.RequiredOfferingId,
            AppCallerCode = request.AppCallerCode,
            ModelType = request.ModelType,
            EndpointPath = request.EndpointPath,
            ExpectedModel = outboundExpectedModel,
            // Serving 只负责按池身份恢复 ApiKey，不得重新选择池成员；否则首次命中的
            // OpenRouter Seedance 可能在发送阶段被池优先级改选成 OpenAI Sora。
            PinnedPlatformId = shouldPinResolvedPoolMember ? resolution.ActualPlatformId : request.PinnedPlatformId,
            PinnedModelId = shouldPinResolvedPoolMember ? resolution.ActualModel : request.PinnedModelId,
            RequestBody = request.RequestBody,
            IsMultipart = request.IsMultipart,
            MultipartFields = request.MultipartFields,
            MultipartFiles = null,
            MultipartFileRefs = multipartFileRefs,
            HttpMethod = request.HttpMethod,
            ExtraHeaders = request.ExtraHeaders,
            TimeoutSeconds = request.TimeoutSeconds,
            ExpectBinaryResponse = request.ExpectBinaryResponse,
            Context = httpTaggedContext,
        };

        try
        {
            using var http = CreateHttp(infiniteTimeout: false, outboundRequest.TimeoutSeconds);
            authorizedMessage.Content = JsonBody(outboundRequest);
            using var resp = await http.SendAsync(authorizedMessage, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (outboundRequest.AppCallerCode == AppCallerRegistry.McpSpeech.Synthesize
                && outboundRequest.ModelType == ModelTypes.Tts && ReadSpeechRejection(resp, body) is { } rejected)
                return rejected;
            var structured = TryDeserializeRawResponse(body);
            if (structured is not null)
            {
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                    _failoverNotifier,
                    structured.ErrorCode,
                    structured.ErrorMessage,
                    structured.Resolution?.ActualPlatformName
                    ?? structured.Resolution?.ActualPlatformId
                    ?? resolution.ActualPlatformName
                    ?? resolution.ActualPlatformId,
                    structured.Resolution?.ActualModel ?? resolution.ActualModel,
                    _logger,
                    structured.Resolution?.BillingAlerts);
                return structured;
            }
            if (!resp.IsSuccessStatusCode)
            {
                return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR",
                    $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}", (int)resp.StatusCode);
            }
            return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", "serving 响应反序列化为空");
        }
        catch (TaskExecutionAdmissionException ex)
        {
            return GatewayRawResponse.Fail(ex.Code, ex.Message, ex.StatusCode);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] SendRawWithResolutionAsync 失败 base={Base}", _baseUrl);
            return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", ex.Message);
        }
    }

    public async Task<GatewayRawResponse> TestUpstreamProfileAsync(
        GatewayUpstreamProfileTestRequest request,
        CancellationToken ct = default)
    {
        try
        {
            using var http = CreateHttp(infiniteTimeout: false);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/profile-test");
            ApplyRoutingHeaders(req, request.AppCallerCode, request.Context);
            await AuthorizedGatewayRequest.PrepareAsync(req, _taskAuthorizer, request.AppCallerCode, request.Context, ct);
            req.Content = JsonBody(request);
            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            var structured = TryDeserializeRawResponse(body);
            if (structured is not null)
            {
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                    _failoverNotifier,
                    structured.ErrorCode,
                    structured.ErrorMessage,
                    structured.Resolution?.ActualPlatformName ?? structured.Resolution?.ActualPlatformId,
                    structured.Resolution?.ActualModel ?? request.Model,
                    _logger,
                    structured.Resolution?.BillingAlerts);
                return structured;
            }
            if (!resp.IsSuccessStatusCode)
            {
                return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR",
                    $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}", (int)resp.StatusCode);
            }

            return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", "serving 响应反序列化为空");
        }
        catch (TaskExecutionAdmissionException ex)
        {
            return GatewayRawResponse.Fail(ex.Code, ex.Message, ex.StatusCode);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] TestUpstreamProfileAsync 失败 base={Base}", _baseUrl);
            return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", ex.Message);
        }
    }

    private static async Task<Dictionary<string, MultipartFileRef>> UploadMultipartFileRefsAsync(
        Dictionary<string, (string FileName, byte[] Content, string MimeType)> files,
        IAssetStorage storage,
        LlmGatewayDataContext? gatewayData,
        string tenantId,
        string requestId,
        int failedMultipartHours,
        CancellationToken ct)
    {
        var refs = new Dictionary<string, MultipartFileRef>(StringComparer.Ordinal);
        var requestSegment = Guid.NewGuid().ToString("N");
        try
        {
            foreach (var (fieldName, fileInfo) in files)
            {
                var safeField = SafeKeySegment(fieldName, "file");
                var safeFileName = SafeFileName(fileInfo.FileName, $"{safeField}.bin");
                var ext = SafeExtension(Path.GetExtension(safeFileName));
                var sha256 = Sha256Hex(fileInfo.Content);
                var key = $"llmgw/multipart/{DateTime.UtcNow:yyyyMMdd}/{requestSegment}/{safeField}-{sha256[..16]}{ext}";

                await storage.UploadToKeyAsync(key, fileInfo.Content, fileInfo.MimeType, ct, "private, max-age=3600");

                refs[fieldName] = new MultipartFileRef
                {
                    RefKey = key,
                    FileName = safeFileName,
                    MimeType = string.IsNullOrWhiteSpace(fileInfo.MimeType) ? "application/octet-stream" : fileInfo.MimeType,
                    SizeBytes = fileInfo.Content.LongLength,
                    Sha256 = sha256,
                    Url = storage.BuildUrlForKey(key),
                };

                if (gatewayData is not null)
                {
                    await gatewayData.Database.GetCollection<GatewayMultipartObjectRecord>("llmgw_multipart_objects")
                        .ReplaceOneAsync(
                            x => x.TenantId == tenantId && x.RefKey == key,
                            new GatewayMultipartObjectRecord
                            {
                                TenantId = tenantId,
                                RequestId = requestId,
                                RefKey = key,
                                Sha256 = sha256,
                                SizeBytes = fileInfo.Content.LongLength,
                                Status = "uploaded",
                                ExpiresAt = DateTime.UtcNow.AddHours(failedMultipartHours),
                            },
                            new ReplaceOptions { IsUpsert = true },
                            ct);
                }
            }
        }
        catch
        {
            foreach (var fileRef in refs.Values)
            {
                try { await storage.DeleteByKeyAsync(fileRef.RefKey, CancellationToken.None); }
                catch { /* lifecycle manifest retries cleanup if the process survives */ }
            }
            throw;
        }

        return refs;
    }

    private static void ApplyRoutingHeaders(
        HttpRequestMessage message,
        string appCallerCode,
        GatewayRequestContext? context)
    {
        message.Headers.Remove("X-Gateway-App-Caller");
        message.Headers.TryAddWithoutValidation("X-Gateway-App-Caller", appCallerCode);
        message.Headers.Remove("X-Gateway-Source");
        message.Headers.TryAddWithoutValidation("X-Gateway-Source", "map");
        if (!string.IsNullOrWhiteSpace(context?.RequestId))
        {
            message.Headers.Remove("X-Request-Id");
            message.Headers.TryAddWithoutValidation("X-Request-Id", context.RequestId);
        }
    }

    // 只接受 serving 的准入拒绝信封。上游 429、预算不足、超时和未知结果绝不能重发。
    public static GatewayRawResponse? ReadSpeechRejection(HttpResponseMessage response, string body)
    {
        if ((int)response.StatusCode != 429 || response.Headers.RetryAfter?.Delta is not { } retry
            || retry <= TimeSpan.Zero || retry > TimeSpan.FromDays(1)) return null;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Object || doc.RootElement.TryGetProperty("statusCode", out _)
                || doc.RootElement.TryGetProperty("StatusCode", out _)
                || !doc.RootElement.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object
                || !error.TryGetProperty("code", out var value) || value.ValueKind != JsonValueKind.String
                || !(error.TryGetProperty("windowStart", out var stamp) || error.TryGetProperty("WindowStart", out stamp))
                || stamp.ValueKind != JsonValueKind.String
                || !stamp.TryGetDateTime(out _)) return null;
            var code = value.GetString();
            if (code is not ("AUTOMATIC_CONSUMPTION_LIMITED" or "GATEWAY_SAFETY_LIMITED"
                or "TENANT_RATE_LIMITED" or "APP_CALLER_RATE_LIMITED")) return null;
            var personal = response.Headers.TryGetValues("X-LLMGW-Safety-Scope", out var scopes)
                && scopes.Contains(PrdAgent.GatewayTransport.SpeechRequestRate.Scope);
            return new GatewayRawResponse { StatusCode = 429, ErrorCode = code, ErrorMessage = "语音请求正在等待可用次数。",
                RejectedUntilUtc = DateTime.UtcNow.Add(retry), PersonalRateWindow = personal };
        }
        catch (JsonException) { return null; }
    }

    private static GatewayRawResponse? TryDeserializeRawResponse(string body)
    {
        try
        {
            var result = JsonSerializer.Deserialize<GatewayRawResponse>(body, JsonOpts);
            return result is not null
                   && (result.StatusCode is >= 100 and <= 599
                       || !string.IsNullOrWhiteSpace(result.ErrorCode))
                ? result
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static GatewayResponse? TryDeserializeGatewayResponse(string body)
    {
        try
        {
            var result = JsonSerializer.Deserialize<GatewayResponse>(body, JsonOpts);
            return result is not null
                   && (result.StatusCode is >= 100 and <= 599
                       || !string.IsNullOrWhiteSpace(result.ErrorCode))
                ? result
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string Sha256Hex(byte[] bytes)
    {
        using var sha = SHA256.Create();
        return Convert.ToHexString(sha.ComputeHash(bytes)).ToLowerInvariant();
    }

    private static string SafeFileName(string? fileName, string fallback)
    {
        var name = Path.GetFileName((fileName ?? string.Empty).Trim());
        return string.IsNullOrWhiteSpace(name) ? fallback : name;
    }

    private static string SafeExtension(string? ext)
    {
        var e = (ext ?? string.Empty).Trim().ToLowerInvariant();
        if (string.IsNullOrWhiteSpace(e)) return ".bin";
        if (!e.StartsWith('.')) e = "." + e;
        return e.Length <= 16 && e.Skip(1).All(ch => char.IsLetterOrDigit(ch)) ? e : ".bin";
    }

    private static string SafeKeySegment(string? value, string fallback)
    {
        var raw = (value ?? string.Empty).Trim().ToLowerInvariant();
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw)
        {
            sb.Append(char.IsLetterOrDigit(ch) ? ch : '-');
        }

        var cleaned = sb.ToString().Trim('-');
        while (cleaned.Contains("--", StringComparison.Ordinal))
        {
            cleaned = cleaned.Replace("--", "-", StringComparison.Ordinal);
        }

        return string.IsNullOrWhiteSpace(cleaned) ? fallback : cleaned;
    }

    public Task<GatewayModelResolution> ResolveModelAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
        // 远程解析只返回元信息；真正的 send/raw 会在 Serving 再解析并领取执行租约。
        // 所有旧调用方也走只读入口，避免模型面板、能力预检或调度预读抢走恢复名额。
        => ResolveModelCoreAsync(appCallerCode, modelType, expectedModel, pinnedPlatformId, pinnedModelId, ct);

    public Task<GatewayModelResolution> ResolveModelMetadataAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
        => ResolveModelCoreAsync(appCallerCode, modelType, expectedModel, pinnedPlatformId, pinnedModelId, ct);

    private async Task<GatewayModelResolution> ResolveModelCoreAsync(
        string appCallerCode, string modelType, string? expectedModel,
        string? pinnedPlatformId, string? pinnedModelId, CancellationToken ct)
    {
        // 注意：ApiKey 在 HTTP 模式下恒为 null（serving 端 [JsonIgnore] 不序列化敏感字段）。
        // 这是预期行为——此解析结果仅供调用方做元信息展示，真正发送时由网关在 send/raw 重新解析。
        try
        {
            using var http = CreateHttp(infiniteTimeout: false);
            var dto = new
            {
                AppCallerCode = appCallerCode,
                ModelType = modelType,
                ExpectedModel = expectedModel,
                PinnedPlatformId = pinnedPlatformId,
                PinnedModelId = pinnedModelId,
                ReadOnlyMetadata = true,
            };
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/resolve") { Content = JsonBody(dto) };
            ApplyRoutingHeaders(req, appCallerCode, new GatewayRequestContext { SourceSystem = "map" });
            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                return new GatewayModelResolution
                {
                    Success = false,
                    ErrorMessage = $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}",
                };
            }
            // 旧 serving 会忽略未知 body 字段。必须收到明确只读确认，不能把普通解析当元信息。
            if (!resp.Headers.TryGetValues(ILlmGateway.MetadataResolutionPurposeHeader, out var purposes)
                || string.Join(",", purposes) != ILlmGateway.ReadOnlyMetadataPurpose)
                return new GatewayModelResolution { Success = false, ErrorMessage = "serving 未确认只读元信息用途，请核对 API 与 LLMGW 发布版本" };
            var result = JsonSerializer.Deserialize<GatewayModelResolution>(body, JsonOpts);
            return result ?? new GatewayModelResolution { Success = false, ErrorMessage = "serving 响应反序列化为空" };
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] ResolveModelAsync 失败 base={Base}", _baseUrl);
            return new GatewayModelResolution { Success = false, ErrorMessage = ex.Message };
        }
    }

    public async Task<GatewayModelResolution> ResolveOfferingAsync(
        string appCallerCode,
        string modelType,
        string offeringId,
        CancellationToken ct = default)
    {
        try
        {
            using var http = CreateHttp(infiniteTimeout: false);
            var dto = new
            {
                AppCallerCode = appCallerCode,
                ModelType = modelType,
                OfferingId = offeringId,
            };
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/resolve") { Content = JsonBody(dto) };
            ApplyRoutingHeaders(req, appCallerCode, new GatewayRequestContext { SourceSystem = "map" });
            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                return new GatewayModelResolution
                {
                    Success = false,
                    ErrorMessage = $"serving 返回 {(int)resp.StatusCode}: {Truncate(body)}",
                };
            }

            return JsonSerializer.Deserialize<GatewayModelResolution>(body, JsonOpts)
                   ?? new GatewayModelResolution { Success = false, ErrorMessage = "serving 响应反序列化为空" };
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[HttpLlmGatewayClient] ResolveOfferingAsync 失败 base={Base}", _baseUrl);
            return new GatewayModelResolution { Success = false, ErrorMessage = ex.Message };
        }
    }

    public async Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
        string appCallerCode,
        string modelType,
        CancellationToken ct = default)
    {
        try
        {
            using var http = CreateHttp(infiniteTimeout: false);
            var url = $"{_baseUrl}/gw/v1/pools?appCallerCode={Uri.EscapeDataString(appCallerCode)}&modelType={Uri.EscapeDataString(modelType)}";
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            ApplyRoutingHeaders(req, appCallerCode, new GatewayRequestContext { SourceSystem = "map" });
            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                // serving 不可达 / 鉴权失败 / 坏负载 不能伪装成「空池」——否则 admin/smoke 看到「无可用池」
                // 却分不清网关其实是 down 的（Cursor Bugbot）。错误向上抛，让调用方区分
                // 「真的没池」(200 + []) 与「网关故障」。
                _logger.LogWarning("[HttpLlmGatewayClient] GetAvailablePoolsAsync serving 返回 {Code}: {Body}",
                    (int)resp.StatusCode, Truncate(body));
                throw new InvalidOperationException(
                    $"serving /gw/v1/pools 返回 {(int)resp.StatusCode}: {Truncate(body)}");
            }
            var result = JsonSerializer.Deserialize<List<AvailableModelPool>>(body, JsonOpts);
            // 200 + 空数组 = 真的没可用池（合法），照常返回空；只有上面的非成功/异常才视为故障。
            return result ?? new List<AvailableModelPool>();
        }
        catch (Exception ex)
        {
            // 传输异常（连不上 serving / 超时 / 反序列化失败）同样向上抛，不静默吞成空池。
            _logger.LogError(ex, "[HttpLlmGatewayClient] GetAvailablePoolsAsync 失败 base={Base}", _baseUrl);
            throw;
        }
    }

    public async Task<ModelLifecycleAdvisory> GetModelAdvisoryAsync(
        string appCallerCode, string modelType, string? expectedModel, CancellationToken ct)
    {
        using var http = CreateHttp(infiniteTimeout: false);
        http.Timeout = TimeSpan.FromSeconds(20);
        var query = "?modelType=" + Uri.EscapeDataString(modelType);
        if (!string.IsNullOrWhiteSpace(expectedModel)) query += "&expectedModel=" + Uri.EscapeDataString(expectedModel);
        using var request = new HttpRequestMessage(HttpMethod.Get, _baseUrl + ModelLifecycleAdvisory.Path + query);
        ApplyRoutingHeaders(request, appCallerCode, new GatewayRequestContext { SourceSystem = "map" });
        using var response = await http.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        using var body = await response.Content.ReadAsStreamAsync(ct);
        return await JsonSerializer.DeserializeAsync<ModelLifecycleAdvisory>(body, JsonOpts, ct)
            ?? throw new InvalidOperationException("网关返回的模型淘汰状态为空。");
    }

    public async Task<List<ImageGen.GatewayImageModel>> GetImageModelsAsync(string appCallerCode, CancellationToken ct = default)
    {
        using var http = CreateHttp(infiniteTimeout: false);
        http.Timeout = TimeSpan.FromSeconds(20);
        using var request = new HttpRequestMessage(HttpMethod.Get,
            $"{_baseUrl}/gw/v1/image-models?appCallerCode={Uri.EscapeDataString(appCallerCode)}");
        ApplyRoutingHeaders(request, appCallerCode, new GatewayRequestContext { SourceSystem = "map" });
        using var response = await http.SendAsync(request, ct);
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadAsStringAsync(ct);
        try
        {
            return JsonSerializer.Deserialize<List<ImageGen.GatewayImageModel>>(body, JsonOpts)
                ?? throw new InvalidOperationException("网关模型目录响应为空。");
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("网关模型目录响应格式不正确。", ex);
        }
    }

    /// <summary>业务参数直达 serving；不在 MAP 预解析型号、尺寸或供应商协议。</summary>
    public async Task<GatewayRawResponse> GenerateImageAsync(GatewayRawRequest request, CancellationToken ct)
    {
        if (request.CanonicalImageRequest is null || string.IsNullOrWhiteSpace(request.RequiredLogicalModelPublicId)
            || request.RequestBody is not null || request.IsMultipart)
            return GatewayRawResponse.Fail("IMAGE_REQUEST_INVALID", "图片请求必须指定业务模型和标准参数。", 400);
        try
        {
            using var http = CreateHttp(infiniteTimeout: false, request.TimeoutSeconds);
            using var message = new HttpRequestMessage(HttpMethod.Post, $"{_baseUrl}/gw/v1/raw");
            ApplyRoutingHeaders(message, request.AppCallerCode, request.Context);
            await AuthorizedGatewayRequest.PrepareAsync(message, _taskAuthorizer, request.AppCallerCode, request.Context, ct);
            message.Content = JsonBody(request);
            using var response = await http.SendAsync(message, ct);
            var body = await response.Content.ReadAsStringAsync(ct);
            var result = TryDeserializeRawResponse(body)
                ?? GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", "模型网关暂时无法返回结果，请稍后重试。", (int)response.StatusCode);
            await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
                _failoverNotifier, result.ErrorCode, result.ErrorMessage,
                result.Resolution?.ActualPlatformName ?? result.Resolution?.ActualPlatformId,
                result.Resolution?.ActualModel ?? request.RequiredLogicalModelPublicId,
                _logger, result.Resolution?.BillingAlerts);
            return result;
        }
        catch (TaskExecutionAdmissionException ex)
        {
            return GatewayRawResponse.Fail(ex.Code, ex.Message, ex.StatusCode);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException)
        {
            _logger.LogWarning(ex, "业务生图请求未完成");
            return GatewayRawResponse.Fail("GATEWAY_HTTP_ERROR", "模型网关暂时不可用，请稍后重试。", 503);
        }
    }

    public Core.Interfaces.ILLMClient CreateClient(
        string appCallerCode,
        string modelType,
        int maxTokens = 4096,
        double temperature = 0.2,
        bool includeThinking = false,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null)
    {
        return new HttpLlmClient(
            _httpFactory, _baseUrl, _gatewayKey,
            appCallerCode, modelType, maxTokens, temperature, includeThinking, expectedModel, pinnedPlatformId, pinnedModelId,
            JsonOpts, _logger, _ctxAccessor, failoverNotifier: _failoverNotifier,
            taskAuthorizer: _taskAuthorizer);
    }

    private static string Truncate(string? s, int max = 500)
        => string.IsNullOrEmpty(s) ? string.Empty : (s.Length <= max ? s : s.Substring(0, max));
}
