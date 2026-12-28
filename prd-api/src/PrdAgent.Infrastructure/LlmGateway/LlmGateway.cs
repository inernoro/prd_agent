using PrdAgent.Core.Security;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using PrdAgent.Infrastructure.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.LLM;
using PrdAgent.Infrastructure.LlmGateway.Adapters;
using PrdAgent.Infrastructure.LlmGateway.Transformers;
using CoreGateway = PrdAgent.Core.Interfaces.LlmGateway;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.LlmGateway.Adapters;

namespace PrdAgent.Infrastructure.LlmGateway;

/// <summary>
/// LLM Gateway 核心实现 - 所有大模型调用的守门员
/// </summary>
public partial class LlmGateway : ILlmGateway, CoreGateway.ILlmGateway
{
    private readonly IModelResolver _modelResolver;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<LlmGateway> _logger;
    private readonly ILlmRequestLogWriter? _logWriter;
    private readonly ILLMRequestContextAccessor? _contextAccessor;
    private readonly ModelPool.IPoolFailoverNotifier? _failoverNotifier;
    private readonly IDoubaoStreamAsrExecutor _doubaoStreamAsr;
    private readonly GatewayProviderConcurrencyCoordinator? _concurrencyCoordinator;
    private readonly IGatewayInvocationAuthority? _invocationAuthority;
    private readonly GatewayBarkAlertService? _barkAlerts;
    private readonly string _internalTenantId;
    private readonly string? _openRouterReferer;
    private readonly int _firstByteTimeoutSeconds;
    private readonly Dictionary<string, IGatewayAdapter> _adapters = new(StringComparer.OrdinalIgnoreCase);
    private readonly ExchangeTransformerRegistry _transformerRegistry = new();
    private static readonly HashSet<string> StrictParameterCapabilityKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "seed",
        "stop",
        "frequency_penalty",
        "presence_penalty",
        "modalities",
        "audio",
        "prediction",
        "stream_options",
        "service_tier",
        "store",
        "user",
        "n",
        "temperature",
        "top_p",
        "reasoning",
        "reasoning_effort"
    };
    private const string InvalidAppCallerErrorCode = "APP_CALLER_INVALID";
    private const string MaxTokensField = "max_tokens";
    private const string MaxCompletionTokensField = "max_completion_tokens";
    private static readonly TimeSpan TerminalUsageDrainTimeout = TimeSpan.FromMilliseconds(500);

    public LlmGateway(
        IModelResolver modelResolver,
        IHttpClientFactory httpClientFactory,
        ILogger<LlmGateway> logger,
        ILlmRequestLogWriter? logWriter = null,
        ILLMRequestContextAccessor? contextAccessor = null,
        ModelPool.IPoolFailoverNotifier? failoverNotifier = null,
        IDoubaoStreamAsrExecutor? doubaoStreamAsr = null,
        GatewayProviderConcurrencyCoordinator? concurrencyCoordinator = null,
        IConfiguration? configuration = null,
        ISafeOutboundWebSocketConnector? safeWebSocketConnector = null,
        IGatewayInvocationAuthority? invocationAuthority = null,
        GatewayBarkAlertService? barkAlerts = null)
    {
        _modelResolver = modelResolver;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
        _logWriter = logWriter;
        _contextAccessor = contextAccessor;
        _failoverNotifier = failoverNotifier;
        _concurrencyCoordinator = concurrencyCoordinator;
        _invocationAuthority = invocationAuthority;
        _barkAlerts = barkAlerts;
        _internalTenantId = configuration?["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } tenantId
            ? tenantId
            : GatewayTenantDefaults.InternalTenantId;
        _openRouterReferer = OpenRouterAttribution.ResolveReferer(configuration);
        _firstByteTimeoutSeconds = int.TryParse(configuration?["LlmGateway:FirstByteTimeoutSeconds"], out var firstByteSeconds)
            ? Math.Clamp(firstByteSeconds, 1, 30) : 30;
        _doubaoStreamAsr = doubaoStreamAsr
            ?? new DoubaoStreamAsrService(NullLogger<DoubaoStreamAsrService>.Instance, safeWebSocketConnector);

        // 注册适配器
        RegisterAdapter(new OpenAIGatewayAdapter());
        RegisterAdapter(new ClaudeGatewayAdapter());
    }

    private void RegisterAdapter(IGatewayAdapter adapter)
    {
        _adapters[adapter.PlatformType] = adapter;
    }

    private bool IsExternalTenant(string? tenantId)
        => !string.IsNullOrWhiteSpace(tenantId)
           && !string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal);

    /// <summary>
    /// 计算是否实际允许思考内容透传。
    /// Intent 模型类型强制禁止思考输出，其他类型尊重请求方的 IncludeThinking 设置。
    /// </summary>
    public static bool IsThinkingEffective(bool includeThinking, string modelType)
    {
        return includeThinking
            && !string.Equals(modelType, ModelTypes.Intent, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// OpenAI chat 的预算字段按已解析型号统一；同义预算取最小值，再由模型上限收紧。
    /// 普通 chat 与 Exchange 原始请求共用，避免重复字段或覆盖调用方更小的额度。
    /// </summary>
    private static void NormalizeOpenAiChatTokenField(JsonObject requestBody, ModelResolutionResult resolution)
    {
        if (!UsesOpenAiProtocol(resolution)
            || requestBody["messages"] is not JsonArray
            || !UsesCompletionTokenBudget(resolution.ActualModel))
            return;
        var fields = new[] { MaxTokensField, MaxCompletionTokensField, "max_output_tokens" };
        var positiveCaps = fields.Select(field => requestBody[field] is { } node
                && TryReadInt(node, out var value) && value > 0 ? (int?)value : null)
            .Where(value => value.HasValue).ToArray();
        if (positiveCaps.Length > 0)
            requestBody[MaxCompletionTokensField] = positiveCaps.Min()!.Value;
        else if (!requestBody.ContainsKey(MaxCompletionTokensField)
                 && requestBody.TryGetPropertyValue(MaxTokensField, out var maxTokens))
            requestBody[MaxCompletionTokensField] = maxTokens?.DeepClone();
        requestBody.Remove(MaxTokensField);
        requestBody.Remove("max_output_tokens");
    }

    internal static int? ApplyResolvedMaxTokensCap(JsonObject requestBody, ModelResolutionResult resolution)
    {
        // 先收编再限流：顺序反过来的话，cap 已经按目标字段写完了，收编再把 max_tokens
        // 搬过来会把刚限好的值又盖回去。
        NormalizeOpenAiChatTokenField(requestBody, resolution);

        var cap = resolution.MaxTokens;
        if (cap is not > 0)
            return null;

        var tokenField = UsesOpenAiProtocol(resolution)
                         && UsesCompletionTokenBudget(resolution.ActualModel)
                         && requestBody["messages"] is JsonArray
            ? MaxCompletionTokensField
            : MaxTokensField;

        if (!requestBody.TryGetPropertyValue(tokenField, out var raw) || raw == null)
        {
            requestBody[tokenField] = cap.Value;
            return cap.Value;
        }

        if (!TryReadInt(raw, out var requested))
            return null;

        if (requested > cap.Value)
        {
            requestBody[tokenField] = cap.Value;
            return cap.Value;
        }

        return null;
    }

    private static JsonObject CloneEffectiveRequestBody(GatewayRequest request)
    {
        var body = request.GetEffectiveRequestBody();
        return body.DeepClone() as JsonObject ?? new JsonObject();
    }

    private static List<ModelResolutionResult> GetProviderRetryResolutions(
        ModelResolutionResult resolution,
        GatewayRequest request)
    {
        var candidates = new List<ModelResolutionResult> { resolution };
        if (request.Context?.IsHealthProbe == true
            || (IsProviderPinnedExpectedModel(resolution, request.ExpectedModel))
            || !string.IsNullOrWhiteSpace(request.PinnedPlatformId)
            || !string.IsNullOrWhiteSpace(request.PinnedModelId))
        {
            return candidates;
        }

        if (resolution.RetryCandidates is { Count: > 0 })
        {
            candidates.AddRange(resolution.RetryCandidates.Where(c =>
                c.Success
                && !string.IsNullOrWhiteSpace(c.ActualModel)
                && (string.IsNullOrWhiteSpace(resolution.LogicalModelId)
                    || string.Equals(c.LogicalModelId, resolution.LogicalModelId, StringComparison.Ordinal))
                && (!string.Equals(c.ActualPlatformId, resolution.ActualPlatformId, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(c.ActualModel, resolution.ActualModel, StringComparison.OrdinalIgnoreCase))));
        }

        return LimitProviderRetryResolutions(resolution, candidates.Skip(1));
    }

    private static List<ModelResolutionResult> GetProviderRetryResolutions(
        ModelResolutionResult resolution,
        GatewayRawRequest request)
    {
        var candidates = new List<ModelResolutionResult> { resolution };
        if (request.Context?.IsHealthProbe == true
            || (IsProviderPinnedExpectedModel(resolution, request.ExpectedModel))
            || !string.IsNullOrWhiteSpace(request.PinnedPlatformId)
            || !string.IsNullOrWhiteSpace(request.PinnedModelId)
            || !string.IsNullOrWhiteSpace(request.RequiredOfferingId))
        {
            return candidates;
        }

        if (resolution.RetryCandidates is { Count: > 0 })
        {
            candidates.AddRange(resolution.RetryCandidates.Where(c =>
                c.Success
                && !string.IsNullOrWhiteSpace(c.ActualModel)
                && (string.IsNullOrWhiteSpace(resolution.LogicalModelId)
                    || string.Equals(c.LogicalModelId, resolution.LogicalModelId, StringComparison.Ordinal))
                && (!string.Equals(c.ActualPlatformId, resolution.ActualPlatformId, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(c.ActualModel, resolution.ActualModel, StringComparison.OrdinalIgnoreCase))));
        }

        return LimitProviderRetryResolutions(resolution, candidates.Skip(1));
    }

    private static List<ModelResolutionResult> LimitProviderRetryResolutions(
        ModelResolutionResult primary,
        IEnumerable<ModelResolutionResult> retryCandidates)
    {
        var maxAttempts = GetProviderRetryMaxAttempts();
        var retryBudget = Math.Max(0, maxAttempts - 1);
        if (retryBudget == 0)
            return [primary];

        var uniqueCandidates = retryCandidates
            .GroupBy(c => $"{c.ActualPlatformId}::{c.ActualModel}", StringComparer.OrdinalIgnoreCase)
            .Select(g => g.First())
            .ToList();

        // 跨池兜底必须预留一个尝试位。否则同池有两个成员时，默认两次重试上限会在
        // 进入第二个模型池前耗尽，导致调用方配置的跨池自愈形同虚设。
        var crossPoolCandidate = uniqueCandidates.FirstOrDefault(candidate => !IsSameModelPool(primary, candidate));
        var orderedCandidates = new List<ModelResolutionResult>();
        if (crossPoolCandidate is not null && retryBudget > 0)
        {
            var samePoolCandidates = uniqueCandidates
                .Where(candidate => IsSameModelPool(primary, candidate))
                .ToList();
            // 半开候选本身就是恢复探测。若它作为 primary 失败，优先给同池健康成员
            // 一次机会；否则默认两次尝试会直接跳到跨池，造成同池仍可用却被误判失效。
            var primaryIsHalfOpenRecovery = string.Equals(
                primary.HealthStatus,
                ModelHealthStatus.Unavailable.ToString(),
                StringComparison.OrdinalIgnoreCase);
            var samePoolBudget = primaryIsHalfOpenRecovery
                ? Math.Min(1, retryBudget)
                : Math.Max(0, retryBudget - 1);
            orderedCandidates.AddRange(samePoolCandidates.Take(samePoolBudget));
            if (orderedCandidates.Count < retryBudget)
                orderedCandidates.Add(crossPoolCandidate);
            orderedCandidates.AddRange(uniqueCandidates.Where(candidate =>
                !ReferenceEquals(candidate, crossPoolCandidate)
                && !orderedCandidates.Contains(candidate)));
        }
        else
        {
            orderedCandidates.AddRange(uniqueCandidates);
        }

        return new[] { primary }
            .Concat(orderedCandidates)
            .Take(maxAttempts)
            .ToList();
    }

    private static bool IsSameModelPool(ModelResolutionResult left, ModelResolutionResult right)
    {
        if (!string.IsNullOrWhiteSpace(left.ModelGroupId)
            && !string.IsNullOrWhiteSpace(right.ModelGroupId))
        {
            return string.Equals(left.ModelGroupId, right.ModelGroupId, StringComparison.OrdinalIgnoreCase);
        }

        return string.Equals(left.ModelGroupCode, right.ModelGroupCode, StringComparison.OrdinalIgnoreCase)
            || string.Equals(left.ModelGroupName, right.ModelGroupName, StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsProviderPinnedExpectedModel(
        ModelResolutionResult resolution,
        string? expectedModel)
    {
        if (string.IsNullOrWhiteSpace(expectedModel)
            || !string.IsNullOrWhiteSpace(resolution.LogicalModelId))
        {
            return false;
        }

        if (resolution.ResolutionType is "GatewayRegistryPool" or "DedicatedPool" or "DefaultPool")
        {
            return false;
        }

        // 选定模型池不是钉死某个 Provider。池身份允许同池 RetryCandidates 和半开成员
        // 继续接管；只有显式传入 Provider 模型名时才关闭候选切换。
        var requested = expectedModel.Trim();
        var isPoolIdentity = string.Equals(requested, resolution.ModelGroupId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(requested, resolution.ModelGroupCode, StringComparison.OrdinalIgnoreCase)
            || string.Equals(requested, resolution.ModelGroupName, StringComparison.OrdinalIgnoreCase);
        return !isPoolIdentity;
    }

    private static int GetProviderRetryMaxAttempts()
    {
        var raw = Environment.GetEnvironmentVariable("LLMGW_PROVIDER_RETRY_MAX_ATTEMPTS");
        if (!int.TryParse(raw, out var parsed))
            parsed = 2;
        return Math.Clamp(parsed, 1, 4);
    }

    private static bool ShouldRetryProviderStatus(int statusCode)
        // 只对明确未执行的拒绝恢复；超时、冲突和 5xx 缺少执行证明时不重放付费请求。
        => statusCode is >= 401 and <= 404 or 425 or 429;

    /// <summary>
    /// 图片请求已经通过 canonical IR 证明包含有效描述时，部分上游仍会把协议或能力不匹配
    /// 错报成 400 输入错误。此类错误属于 Offering 故障，应切换同一逻辑模型的下一供给；
    /// 普通参数错误仍保持终止，避免重复发送用户的无效请求。
    /// </summary>
    internal static bool ShouldRetryRawProviderResponse(
        int statusCode,
        string? responseBody,
        GatewayRawRequest request)
    {
        if (IsContentPolicyDenial(statusCode, responseBody))
            return false;

        if (ShouldRetryProviderStatus(statusCode))
            return true;

        var canonical = request.CanonicalImageRequest;
        if (statusCode != 400
            || canonical is null
            || string.IsNullOrWhiteSpace(canonical.Prompt))
        {
            return false;
        }

        var message = TryExtractErrorMessage(responseBody ?? string.Empty) ?? responseBody ?? string.Empty;
        return IsImageOfferingCapabilityMismatch(message);
    }

    internal static bool ShouldQuarantineRawProviderResponse(
        int statusCode,
        string? responseBody,
        GatewayRawRequest request)
    {
        if (IsContentPolicyDenial(statusCode, responseBody))
            return false;

        // 凭据、付费和授权错误与请求类型无关。ASR、视频等非图片 Raw 请求同样必须隔离
        // 故障 Offering，避免每个后续用户都重复命中同一坏路由。
        if (statusCode is >= 401 and <= 403)
            return true;

        // 404 既可能表示模型/Endpoint 配错，也可能只是本次视频任务已过期。只有响应明确指向
        // Offering 配置时才永久隔离；资源级 404 只结束或切换本次请求，不能影响其他用户。
        if (statusCode == 404)
        {
            var notFoundMessage = TryExtractErrorMessage(responseBody ?? string.Empty)
                ?? responseBody
                ?? string.Empty;
            return IsOfferingConfigurationNotFound(notFoundMessage);
        }

        var canonical = request.CanonicalImageRequest;
        if (canonical is null || string.IsNullOrWhiteSpace(canonical.Prompt))
            return false;

        if (statusCode != 400)
            return false;

        var message = TryExtractErrorMessage(responseBody ?? string.Empty) ?? responseBody ?? string.Empty;
        return IsImageOfferingCapabilityMismatch(message);
    }

    private static bool IsImageOfferingCapabilityMismatch(string message)
        => message.Contains("Input must have at least 1 token", StringComparison.OrdinalIgnoreCase)
           || message.Contains("no endpoints found that support image output", StringComparison.OrdinalIgnoreCase)
           || message.Contains("does not support image generation", StringComparison.OrdinalIgnoreCase)
           || message.Contains("unsupported output modality", StringComparison.OrdinalIgnoreCase)
           || message.Contains("unsupported modalities", StringComparison.OrdinalIgnoreCase);

    private static bool IsOfferingConfigurationNotFound(string message)
    {
        var identifiesMissingResource = message.Contains("not found", StringComparison.OrdinalIgnoreCase)
            || message.Contains("does not exist", StringComparison.OrdinalIgnoreCase)
            || message.Contains("no such", StringComparison.OrdinalIgnoreCase)
            || message.Contains("unknown", StringComparison.OrdinalIgnoreCase)
            || message.Contains("not supported", StringComparison.OrdinalIgnoreCase)
            || message.Contains("unsupported", StringComparison.OrdinalIgnoreCase);
        if (!identifiesMissingResource)
            return false;

        return message.Contains("model", StringComparison.OrdinalIgnoreCase)
            || message.Contains("endpoint", StringComparison.OrdinalIgnoreCase)
            || message.Contains("route", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsContentPolicyDenial(int statusCode, string? responseBody)
    {
        if (statusCode < 400 || string.IsNullOrWhiteSpace(responseBody))
            return false;

        var message = TryExtractErrorMessage(responseBody) ?? string.Empty;
        var diagnostic = $"{message}\n{responseBody}";
        return ImageGenerationUserError.IsContentSafetyDenial(diagnostic);
    }

    private Task RecordRawProviderFailureAsync(
        ModelResolutionResult resolution,
        int statusCode,
        string? responseBody,
        GatewayRawRequest request,
        CancellationToken ct)
    {
        if (IsContentPolicyDenial(statusCode, responseBody))
            return Task.CompletedTask;

        // APIyi 也会用 403 表示额度不足；须先识别额度，再判断凭据/路由永久隔离。
        // 额度补足后允许半开恢复；普通 429 限流仍由下方 4xx 分支忽略。
        if (IsBillingFailure(statusCode, responseBody))
            return _modelResolver.RecordFailureAsync(resolution, ct);

        if (ShouldQuarantineRawProviderResponse(statusCode, responseBody, request))
            return _modelResolver.RecordUnavailableAsync(resolution, ct);

        // 408 表示 Provider 在时限内没有完成请求，属于服务健康失败而不是用户输入错误。
        // 保留回退能力并累计健康失败，避免持续把超时 Offering 排在首位。
        if (statusCode == 408)
            return _modelResolver.RecordFailureAsync(resolution, ct);

        // 其余 4xx 是本次请求级拒绝（尺寸、参考图、mask、限流等），不能累计为
        // Offering 健康失败，否则同类用户输入连续出现会把健康路由错误下线。
        if (statusCode is >= 400 and <= 499)
            return Task.CompletedTask;

        return _modelResolver.RecordFailureAsync(resolution, ct);
    }

    private static bool IsAutoModelPolicy(GatewayRequest request)
        => string.Equals(request.Context?.ModelPolicy, "auto", StringComparison.OrdinalIgnoreCase);

    private static bool TryReadInt(JsonNode node, out int value)
    {
        if (node is JsonValue jsonValue)
        {
            if (jsonValue.TryGetValue<int>(out value))
                return true;
            if (jsonValue.TryGetValue<long>(out var longValue)
                && longValue >= int.MinValue
                && longValue <= int.MaxValue)
            {
                value = (int)longValue;
                return true;
            }
            if (jsonValue.TryGetValue<string>(out var text)
                && int.TryParse(text, out value))
                return true;
        }

        value = default;
        return false;
    }

    /// <inheritdoc />
    public Task<GatewayResponse> SendAsync(GatewayRequest request, CancellationToken ct = default)
        => SendCoreAsync(request, null, ct);

    public Task<GatewayResponse> SendWithAdmissionAsync(GatewayRequest request,
        Func<GatewayPhysicalAdmissionContext, CancellationToken, Task<GatewayResponse?>> admit, CancellationToken ct = default)
        => SendCoreAsync(request, admit ?? throw new ArgumentNullException(nameof(admit)), ct);

    private async Task<GatewayResponse> SendCoreAsync(GatewayRequest request,
        Func<GatewayPhysicalAdmissionContext, CancellationToken, Task<GatewayResponse?>>? admit, CancellationToken ct)
    {
        var billingAlerts = new List<GatewayBillingAlert>();
        _invocationAuthority?.AssertAuthorized(request.AppCallerCode, request.Context);
        if (!TryValidateAppCaller(request.AppCallerCode, request.ModelType, out var error))
        {
            return GatewayResponse.Fail(InvalidAppCallerErrorCode, error, 400);
        }

        var callerCancellation = ct;
        using var deadline = CreateRequestDeadline(ct, request.TimeoutSeconds);
        ct = deadline.Token;
        var startedAt = DateTime.UtcNow;
        string? logId = null;
        List<LlmProviderAttempt>? providerAttempts = null;
        ModelResolutionResult? resolution = null;

        var reachedProvider = false;

        try
        {
            // 1. 使用 ModelResolver 解析模型
            var effectiveExpectedModel = IsAutoModelPolicy(request)
                ? request.ExpectedModel
                : request.GetEffectiveExpectedModel();
            resolution = await _modelResolver.ResolveAsync(
                request.AppCallerCode, request.ModelType, effectiveExpectedModel, request.PinnedPlatformId, request.PinnedModelId, ct);

            if (!resolution.Success || string.IsNullOrWhiteSpace(resolution.ActualModel))
            {
                // 向请求失败的用户发送故障通知
                await TryNotifyUserFailureAsync(request, resolution);

                return GatewayResponse.Fail(resolution.FailureCode ?? "MODEL_NOT_FOUND",
                    resolution.ErrorMessage ?? "未找到可用模型", GatewayRouteFailure.HttpStatusCode(resolution.FailureCode));
            }

            // 2. 选择首个适配器；若首个候选不支持，发送循环会记录失败并尝试后续候选。
            var adapter = GetAdapterForResolution(resolution);

            // 3. 发送请求。候选模型已在 Resolve 阶段一次性算好；发送阶段只消费结果，不再二次 resolve。
            var gatewayTransport = request.Context?.GatewayTransport ?? GatewayTransports.Http;
            providerAttempts = BuildProviderAttempts(resolution, gatewayTransport);
            var retryResolutions = admit is null ? GetProviderRetryResolutions(resolution, request) : new List<ModelResolutionResult> { resolution };
            using var outboundClients = new UpstreamProxyClientScope(_httpClientFactory, IsExternalTenant(request.Context?.TenantId));
            var httpClient = outboundClients.Get(resolution, request.TimeoutSeconds);
            HttpResponseMessage? response = null;
            var responseBody = string.Empty;
            var durationMs = 0L;
            var activeResolution = resolution;
            IGatewayAdapter? activeAdapter = adapter;
            GatewayTokenUsage? tokenUsage = null;
            System.Text.Json.Nodes.JsonArray? toolCalls = null;
            Dictionary<string, System.Text.Json.Nodes.JsonNode?>? extensions = null;
            string? finishReason = null;

            for (var attemptIndex = 0; attemptIndex < retryResolutions.Count; attemptIndex++)
            {
                ct.ThrowIfCancellationRequested();
                activeResolution = retryResolutions[attemptIndex];
                resolution = activeResolution;
                httpClient = outboundClients.Get(activeResolution, request.TimeoutSeconds);
                activeAdapter = GetAdapterForResolution(activeResolution);
                if (activeAdapter == null)
                {
                    var unsupported = $"不支持的平台类型: {activeResolution.PlatformType}";
                    if (attemptIndex == 0 && retryResolutions.Count == 1)
                        return GatewayResponse.Fail("UNSUPPORTED_PLATFORM", unsupported, 400);
                    if (attemptIndex == 0)
                    {
                        CompleteLastSendAttempt(providerAttempts, 400, 0, unsupported);
                    }
                    else
                    {
                        AddProviderAttempt(
                            providerAttempts,
                            activeResolution,
                            stage: "send",
                            transport: gatewayTransport,
                            statusCode: 400,
                            durationMs: 0,
                            error: unsupported,
                            reason: unsupported);
                    }
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            "previous candidate had unsupported platform type");
                    }
                    continue;
                }

                var requestBody = CloneEffectiveRequestBody(request);
                var suppliedParameterNames = CaptureSuppliedParameterNames(request.Context, requestBody);
                requestBody["model"] = activeResolution.ActualModel;
                requestBody["stream"] = false;
                ApplyOpenAiChatCompletionsCompatibility(requestBody, activeResolution, request.Context);
                var cappedMaxTokens = ApplyResolvedMaxTokensCap(requestBody, activeResolution);
                if (cappedMaxTokens.HasValue)
                {
                    _logger.LogInformation(
                        "[LlmGateway] max_tokens 已按模型上限裁剪: AppCallerCode={AppCallerCode}, Model={Model}, MaxTokens={MaxTokens}",
                        request.AppCallerCode, activeResolution.ActualModel, cappedMaxTokens.Value);
                }

                if (TryBuildCapabilityFailure(request, activeResolution, requestBody, out var capabilityError, suppliedParameterNames))
                {
                    var capabilityMessage = capabilityError!.ErrorMessage ?? "模型能力不匹配";
                    if (attemptIndex == 0 && retryResolutions.Count == 1)
                        return capabilityError;
                    CompleteLastSendAttempt(providerAttempts, capabilityError.StatusCode, 0, capabilityMessage);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            "previous candidate failed capability gate");
                    }
                    continue;
                }

                var concurrency = await AcquireProviderConcurrencyAsync(request.Context?.TenantId, activeResolution, request.TimeoutSeconds, ct);
                if (!concurrency.Allowed)
                {
                    var message = ProviderAdmissionMessage(concurrency.ErrorCode);
                    CompleteLastSendAttempt(providerAttempts, 429, 0, message);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            $"previous candidate admission rejected: {concurrency.ErrorCode}");
                        continue;
                    }
                    return GatewayResponse.Fail(concurrency.ErrorCode, message, 429);
                }
                await using var providerLease = concurrency.Lease;

                var endpoint = string.IsNullOrWhiteSpace(activeResolution.OfferingEndpointPath)
                    ? activeAdapter.BuildEndpoint(activeResolution.ApiUrl!, request.ModelType)
                    : BuildOfferingEndpoint(activeResolution.ApiUrl!, activeResolution.OfferingEndpointPath);
                var httpRequest = activeAdapter.BuildHttpRequest(endpoint, activeResolution.ApiKey, requestBody, request.EnablePromptCache,
                    IsThinkingEffective(request.IncludeThinking, request.ModelType));
                ApplyOpenRouterAttribution(httpRequest, activeResolution.ApiUrl, request.AppCallerCode);

                if (logId == null)
                {
                    var gatewayResolution = activeResolution.ToGatewayResolution(billingAlerts);
                    logId = await StartLogAsync(request, gatewayResolution, endpoint, requestBody, startedAt, ct);
                }

                _logger.LogInformation(
                    "[LlmGateway] 向 LLM 发起非流式请求\n" +
                    "  AppCallerCode: {AppCallerCode}\n" +
                    "  ExpectedModel: {ExpectedModel}\n" +
                    "  ActualModel: {ActualModel}\n" +
                    "  Platform: {Platform}\n" +
                    "  Endpoint: {Endpoint}\n" +
                    "  Attempt: {Attempt}/{AttemptCount}",
                    request.AppCallerCode,
                    effectiveExpectedModel ?? "(无)",
                    activeResolution.ActualModel,
                    activeResolution.ActualPlatformName ?? activeResolution.ActualPlatformId,
                    endpoint,
                    attemptIndex + 1,
                    retryResolutions.Count);

                if (admit is not null)
                {
                    var cap = ReadPhysicalOutputCap(requestBody);
                    var denied = await admit(new GatewayPhysicalAdmissionContext(
                        request.Context?.RequestId ?? string.Empty,
                        Encoding.UTF8.GetByteCount(await httpRequest.Content!.ReadAsStringAsync(ct)), cap,
                        activeResolution.LogicalModelPublicId ?? string.Empty,
                        activeResolution.ActualPlatformName ?? activeResolution.ActualPlatformId ?? string.Empty,
                        activeResolution.ActualModel ?? string.Empty, activeResolution.OfferingId,
                        activeResolution.Protocol ?? activeResolution.PlatformType), ct);
                    if (denied is not null) return denied;
                }
                var attemptStartedAt = DateTime.UtcNow;
                try
                {
                    if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                    MarkLastSendAttemptReachedProvider(providerAttempts);
                    reachedProvider = true;
                    response = await httpClient.SendAsync(httpRequest, ct);
                }
                catch (Exception sendException) when (sendException is not TaskExecutionAdmissionException)
                {
                    var sendAttemptDurationMs = (long)(DateTime.UtcNow - attemptStartedAt).TotalMilliseconds;
                    var (sendMessage, sendStatusCode) = ClassifyTransportException(
                        sendException,
                        callerCancellation.IsCancellationRequested);
                    RecordTransportFailure(providerAttempts, sendException, sendStatusCode, sendAttemptDurationMs, sendMessage);
                    _logger.LogWarning(sendException,
                        "[LlmGateway] HttpClient.SendAsync 失败 status={Code} model={Model}",
                        sendStatusCode,
                        activeResolution.ActualModel);
                    if (!callerCancellation.IsCancellationRequested && HasTrackedHealthRoute(activeResolution))
                        await RecordRecoveryFailureAsync(activeResolution, ct);

                    if (!ct.IsCancellationRequested && attemptIndex < retryResolutions.Count - 1
                        && IsConfirmedNotSent(sendException))
                    {
                        AddPendingProviderAttempt(
                            providerAttempts,
                            retryResolutions[attemptIndex + 1],
                            gatewayTransport,
                            $"previous candidate failed with transport status {sendStatusCode}");
                        continue;
                    }

                    throw;
                }
                responseBody = await response.Content.ReadAsStringAsync(ct);
                var attemptDurationMs = (long)(DateTime.UtcNow - attemptStartedAt).TotalMilliseconds;
                var attemptError = response.IsSuccessStatusCode
                    ? null
                    : TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}";
                CaptureBillingAlert(billingAlerts, activeResolution, (int)response.StatusCode, responseBody);
                CompleteLastSendAttempt(providerAttempts, (int)response.StatusCode, attemptDurationMs, attemptError);

                if (response.IsSuccessStatusCode)
                {
                    if (!string.IsNullOrWhiteSpace(activeResolution.OfferingId))
                    {
                        await _modelResolver.RecordOfferingLatencyAsync(activeResolution.OfferingId, attemptDurationMs, ct);
                    }
                    tokenUsage = activeAdapter.ParseTokenUsage(responseBody);
                    // 协议保真：提取工具调用（函数调用），归一为 OpenAI 形状（无则 null，不影响纯文本响应）
                    toolCalls = activeAdapter.ParseToolCalls(responseBody);
                    extensions = activeAdapter.ParseExtensions(responseBody);
                    finishReason = ExtractFinishReason(responseBody);
                }
                else if (!ct.IsCancellationRequested
                         && await TryFailoverPocketOnBillingFailureAsync(
                             activeResolution, (int)response.StatusCode, responseBody, request.Context?.TenantId, logId, ct))
                {
                    AddPendingProviderAttempt(
                        providerAttempts,
                        activeResolution,
                        gatewayTransport,
                        $"pocket quota exhausted with HTTP {(int)response.StatusCode}, switched to pocket #{activeResolution.PocketSlot}");
                    response.Dispose();
                    attemptIndex--;
                    continue;
                }

                // 4. 更新健康状态
                if (HasTrackedHealthRoute(activeResolution))
                {
                    if (response.IsSuccessStatusCode)
                    {
                        await _modelResolver.RecordSuccessAsync(activeResolution, ct);
                    }
                    else
                    {
                        await _modelResolver.RecordFailureAsync(activeResolution, ct);
                    }
                }

                ExcludeRateLimitedProvider(retryResolutions, attemptIndex, (int)response.StatusCode);
                var shouldRetry = !response.IsSuccessStatusCode
                                  && attemptIndex < retryResolutions.Count - 1
                                  && !ct.IsCancellationRequested
                                  && !IsContentPolicyDenial((int)response.StatusCode, responseBody)
                                  && (ShouldRetryProviderStatus((int)response.StatusCode)
                                      || GatewayBillingFailure.Classify((int)response.StatusCode, responseBody) is not null);
                if (!shouldRetry)
                {
                    if (!response.IsSuccessStatusCode)
                    {
                        NotifyPoolAllUnavailableViaBarkIfApplicable(
                            request.Context?.TenantId,
                            activeResolution,
                            request.AppCallerCode,
                            (int)response.StatusCode,
                            attemptError ?? responseBody,
                            logId,
                            allCandidatesExhausted: attemptIndex >= retryResolutions.Count - 1);
                    }
                    break;
                }

                NotifyUpstreamFailoverViaBark(
                    request.Context?.TenantId,
                    activeResolution,
                    retryResolutions[attemptIndex + 1],
                    (int)response.StatusCode,
                    logId);
                _logger.LogWarning(
                    "[LlmGateway] 非流式请求失败，切换下一个 Provider candidate: status={StatusCode}, model={Model}, nextModel={NextModel}",
                    (int)response.StatusCode,
                    activeResolution.ActualModel,
                    retryResolutions[attemptIndex + 1].ActualModel);
                AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                    $"previous candidate failed with HTTP {(int)response.StatusCode}");
                response.Dispose();
            }

            if (response == null)
            {
                var message = "没有可用的 provider retry candidate";
                if (logId != null)
                {
                    _logWriter?.MarkError(logId, message, 400);
                }
                return GatewayResponse.Fail("MODEL_NOT_FOUND", message, 400);
            }

            var endedAt = DateTime.UtcNow;
            durationMs = (long)(endedAt - startedAt).TotalMilliseconds;

            // 5. 写入日志（完成）
            await FinishLogAsync(logId, response, responseBody, tokenUsage, durationMs, toolCalls, finishReason, activeResolution, gatewayTransport, ct, providerAttempts);

            if (GatewayBillingFailure.Classify((int)response.StatusCode, responseBody) == null)
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, null, null, null, null, _logger, billingAlerts);

            if (!response.IsSuccessStatusCode)
            {
                var errorMsg = TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}";
                if (IsBillingFailure((int)response.StatusCode, responseBody))
                {
                    var (qCode, qMsg) = await HandleBillingFailureAsync(
                        activeResolution.ActualPlatformName ?? activeResolution.ActualPlatformId,
                        activeResolution.ActualModel,
                        (int)response.StatusCode,
                        responseBody, billingAlerts);
                    return GatewayResponse.Fail(
                        qCode,
                        qMsg,
                        (int)response.StatusCode,
                        activeResolution.ToGatewayResolution(billingAlerts));
                }
                return GatewayResponse.Fail(IsAmbiguousProviderStatus((int)response.StatusCode)
                    ? OutcomeUnknownErrorCode : "LLM_ERROR", errorMsg, (int)response.StatusCode,
                    activeResolution.ToGatewayResolution(billingAlerts));
            }

            // 从原始响应中提取消息文本内容
            // 纯工具响应允许没有正文；协议封套保留在 RawResponseBody，不伪造为助手文本。
            var messageContent = activeAdapter!.ParseMessageContent(responseBody);
            if (IsValidNonStreamingInferencePayload(responseBody, messageContent, toolCalls is { Count: > 0 }))
            {
                await CommitPocketRefillTrialIfNeededAsync(activeResolution, request.Context?.TenantId, ct);
            }

            return new GatewayResponse
            {
                Success = true,
                StatusCode = (int)response.StatusCode,
                Content = messageContent ?? (toolCalls is { Count: > 0 } ? null : responseBody),
                RawResponseBody = responseBody,
                ToolCalls = toolCalls,
                Extensions = extensions,
                Resolution = activeResolution.ToGatewayResolution(billingAlerts),
                TokenUsage = tokenUsage,
                DurationMs = durationMs,
                LogId = logId
            };
        }
        catch (Exception ex)
        {
            var (msg, code) = ClassifyTransportException(ex, callerCancellation.IsCancellationRequested);
            _logger.LogError(ex, "[LlmGateway] 请求失败 status={Code}", code);
            if (providerAttempts?.LastOrDefault(a => a.Stage == "send") is { EndedAt: null })
                RecordTransportFailure(providerAttempts, ex, code, (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, msg);
            await FinishFailedRecoveryLogAsync(logId, resolution, providerAttempts, code, msg, startedAt);
            if (ex is TaskExecutionAdmissionException rejected && !reachedProvider)
                return new GatewaySendRejectedBeforeSend { Success = false, ErrorCode = rejected.Code, ErrorMessage = msg, StatusCode = code };
            var unknown = providerAttempts?.LastOrDefault(a => a.Stage == "send")?.ReachedProvider == true;
            return GatewayResponse.Fail(ex is TaskExecutionAdmissionException task ? task.Code
                : unknown ? OutcomeUnknownErrorCode : "GATEWAY_ERROR", unknown ? OutcomeUnknownMessage : msg, code,
                resolution?.ToGatewayResolution());
        }
    }

    /// <inheritdoc />
    public IAsyncEnumerable<GatewayStreamChunk> StreamAsync(
        GatewayRequest request,
        CancellationToken ct = default)
        => StreamCoreAsync(request, null, ct);

    internal static int StreamFirstOutputTimeoutSeconds(GatewayRequest request, int defaultSeconds)
    {
        // 快速创作在等待模型初稿时会立即向用户返回进度。本调用方允许长分镜多等一段，仍受整轮预算约束。
        var firstOutputSeconds = request.AppCallerCode == AppCallerRegistry.Admin.WebHosting.QuickCreationBrief
            ? 60 : defaultSeconds;
        return Math.Min(firstOutputSeconds, request.TimeoutSeconds > 0 ? request.TimeoutSeconds : 120);
    }

    private static int ReadPhysicalOutputCap(JsonObject body)
        => new[] { "max_tokens", "max_completion_tokens", "max_output_tokens" }
            .Select(name => body[name] is { } node && TryReadInt(node, out var value) && value > 0 ? value : int.MaxValue)
            .DefaultIfEmpty(int.MaxValue).Min() is var cap && cap != int.MaxValue ? cap : 0;

    /// <inheritdoc />
    public IAsyncEnumerable<GatewayStreamChunk> StreamWithAdmissionAsync(
        GatewayRequest request,
        Func<GatewayPhysicalAdmissionContext, CancellationToken, Task<GatewayStreamChunk?>> admit,
        CancellationToken ct = default)
        => StreamCoreAsync(request, admit ?? throw new ArgumentNullException(nameof(admit)), ct);

    private async IAsyncEnumerable<GatewayStreamChunk> StreamCoreAsync(
        GatewayRequest request,
        Func<GatewayPhysicalAdmissionContext, CancellationToken, Task<GatewayStreamChunk?>>? admit,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        var billingAlerts = new List<GatewayBillingAlert>();
        _invocationAuthority?.AssertAuthorized(request.AppCallerCode, request.Context);
        if (!TryValidateAppCaller(request.AppCallerCode, request.ModelType, out var error))
        {
            yield return GatewayStreamChunk.Fail($"{InvalidAppCallerErrorCode}: {error}");
            yield break;
        }

        var callerCancellation = ct;
        using var deadline = CreateRequestDeadline(ct, request.TimeoutSeconds);
        ct = deadline.Token;
        using var firstByteDeadline = CreateRequestDeadline(ct, StreamFirstOutputTimeoutSeconds(request, _firstByteTimeoutSeconds));
        var startedAt = DateTime.UtcNow;
        string? logId = null;
        DateTime? firstByteAt = null;
        var textBuilder = new StringBuilder();
        // 函数调用增量按 index 合并累积（首个 delta 带 id/name，后续 delta 拼 arguments），用于日志可视化
        var toolCallAccum = new Dictionary<int, System.Text.Json.Nodes.JsonObject>();

        ModelResolutionResult? resolution = null;
        GatewayModelResolution? gatewayResolution = null;
        GatewayTokenUsage? tokenUsage = null;
        GatewayProviderConcurrencyLease? providerLease = null;

        try
        {
            // 1. 使用 ModelResolver 解析模型
            var effectiveExpectedModel = IsAutoModelPolicy(request)
                ? request.ExpectedModel
                : request.GetEffectiveExpectedModel();
            resolution = await _modelResolver.ResolveAsync(
                request.AppCallerCode, request.ModelType, effectiveExpectedModel, request.PinnedPlatformId, request.PinnedModelId, ct);

            if (!resolution.Success || string.IsNullOrWhiteSpace(resolution.ActualModel))
            {
                // 向请求失败的用户发送故障通知
                await TryNotifyUserFailureAsync(request, resolution);

                yield return GatewayStreamChunk.Fail(
                    resolution.ErrorMessage ?? "未找到可用模型",
                    resolution.FailureCode);
                yield break;
            }

            var gatewayTransport = request.Context?.GatewayTransport ?? GatewayTransports.Http;
            var providerAttempts = BuildProviderAttempts(resolution, gatewayTransport);
            // 任务预算是一次物理发送一次预占；受保护请求不在同一逻辑调用内静默切换供应商。
            // 首个候选失败后由上层产生新的 requestId 重试并重新预占，未绑定请求保持既有 fallback。
            var retryResolutions = admit is null
                ? GetProviderRetryResolutions(resolution, request)
                : new List<ModelResolutionResult> { resolution };
            using var outboundClients = new UpstreamProxyClientScope(_httpClientFactory, IsExternalTenant(request.Context?.TenantId));
            var httpClient = outboundClients.Get(resolution, request.TimeoutSeconds);
            HttpResponseMessage? rawResponse = null;
            IGatewayAdapter? adapter = null;
            string? terminalError = null;
            string? terminalErrorCode = null;
            int? terminalStatusCode = null;
            var authorizationRejectedBeforeSend = false;

            for (var attemptIndex = 0; attemptIndex < retryResolutions.Count; attemptIndex++)
            {
                if (ct.IsCancellationRequested || firstByteDeadline.IsCancellationRequested) break;
                resolution = retryResolutions[attemptIndex];
                httpClient = outboundClients.Get(resolution, request.TimeoutSeconds);
                gatewayResolution = resolution.ToGatewayResolution(billingAlerts);
                adapter = GetAdapterForResolution(resolution);
                if (adapter == null)
                {
                    terminalError = $"不支持的平台类型: {resolution.PlatformType}";
                    terminalErrorCode = "UNSUPPORTED_PLATFORM";
                    terminalStatusCode = 400;
                    if (attemptIndex == 0)
                        CompleteLastSendAttempt(providerAttempts, 400, 0, terminalError);
                    else
                        AddProviderAttempt(providerAttempts, resolution, "send", gatewayTransport, 400, 0, terminalError, terminalError);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            "previous candidate had unsupported platform type");
                    }
                    continue;
                }

                var requestBody = CloneEffectiveRequestBody(request);
                var suppliedParameterNames = CaptureSuppliedParameterNames(request.Context, requestBody);
                requestBody["model"] = resolution.ActualModel;
                requestBody["stream"] = true;
                ApplyOpenAiChatCompletionsCompatibility(requestBody, resolution, request.Context);
                var cappedMaxTokens = ApplyResolvedMaxTokensCap(requestBody, resolution);
                if (cappedMaxTokens.HasValue)
                {
                    _logger.LogInformation(
                        "[LlmGateway] max_tokens 已按模型上限裁剪: AppCallerCode={AppCallerCode}, Model={Model}, MaxTokens={MaxTokens}",
                        request.AppCallerCode, resolution.ActualModel, cappedMaxTokens.Value);
                }

                if (TryBuildCapabilityFailure(request, resolution, requestBody, out var capabilityError, suppliedParameterNames))
                {
                    terminalError = capabilityError!.ErrorMessage ?? "模型能力不匹配";
                    terminalErrorCode = capabilityError.ErrorCode;
                    terminalStatusCode = capabilityError.StatusCode;
                    CompleteLastSendAttempt(providerAttempts, capabilityError.StatusCode, 0, terminalError);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            "previous candidate failed capability gate");
                    }
                    continue;
                }

                var concurrency = await AcquireProviderConcurrencyAsync(request.Context?.TenantId, resolution, request.TimeoutSeconds, ct);
                if (!concurrency.Allowed)
                {
                    terminalError = ProviderAdmissionMessage(concurrency.ErrorCode);
                    terminalErrorCode = concurrency.ErrorCode;
                    terminalStatusCode = 429;
                    CompleteLastSendAttempt(providerAttempts, 429, 0, terminalError);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            $"previous candidate admission rejected: {concurrency.ErrorCode}");
                        continue;
                    }
                    break;
                }
                providerLease = concurrency.Lease;

                var endpoint = string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath)
                    ? adapter.BuildEndpoint(resolution.ApiUrl!, request.ModelType)
                    : BuildOfferingEndpoint(resolution.ApiUrl!, resolution.OfferingEndpointPath);
                var httpRequest = adapter.BuildHttpRequest(endpoint, resolution.ApiKey, requestBody, request.EnablePromptCache,
                    IsThinkingEffective(request.IncludeThinking, request.ModelType));
                ApplyOpenRouterAttribution(httpRequest, resolution.ApiUrl, request.AppCallerCode);

                if (admit is not null)
                {
                    var effectiveMaxOutputTokens = new[] { "max_tokens", "max_completion_tokens", "max_output_tokens" }
                        .Select(name => requestBody[name] is { } node && TryReadInt(node, out var value) && value > 0
                            ? value
                            : int.MaxValue)
                        .Min();
                    if (effectiveMaxOutputTokens == int.MaxValue)
                    {
                        yield return GatewayStreamChunk.Fail(
                            "任务输出上限未在物理请求中生效",
                            "GATEWAY_RUNTIME_TASK_OUTPUT_CAP_INVALID");
                        yield break;
                    }
                    var finalBody = await httpRequest.Content!.ReadAsStringAsync(ct);
                    var admissionError = await admit(
                        new GatewayPhysicalAdmissionContext(
                            request.Context?.RequestId ?? string.Empty,
                            Encoding.UTF8.GetByteCount(finalBody),
                            effectiveMaxOutputTokens,
                            resolution.LogicalModelPublicId ?? string.Empty,
                            resolution.ActualPlatformName ?? resolution.ActualPlatformId ?? string.Empty,
                            resolution.ActualModel ?? string.Empty,
                            resolution.OfferingId, resolution.Protocol ?? resolution.PlatformType),
                        ct);
                    if (admissionError is not null)
                    {
                        yield return admissionError;
                        yield break;
                    }
                }

                if (logId == null)
                {
                    logId = await StartLogAsync(request, gatewayResolution, endpoint, requestBody, startedAt, ct);
                }

                _logger.LogInformation(
                    "[LlmGateway] 向 LLM 发起流式请求\n" +
                    "  AppCallerCode: {AppCallerCode}\n" +
                    "  ExpectedModel: {ExpectedModel}\n" +
                    "  ActualModel: {ActualModel}\n" +
                    "  Platform: {Platform}\n" +
                    "  Attempt: {Attempt}/{AttemptCount}",
                    request.AppCallerCode,
                    effectiveExpectedModel ?? "(无)",
                    resolution.ActualModel,
                    resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                    attemptIndex + 1,
                    retryResolutions.Count);

                Exception? sendException = null;
                var attemptStartedAt = DateTime.UtcNow;
                try
                {
                    if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                    MarkLastSendAttemptReachedProvider(providerAttempts);
                    rawResponse = await httpClient.SendAsync(httpRequest, HttpCompletionOption.ResponseHeadersRead, firstByteDeadline.Token);
                }
                catch (Exception ex)
                {
                    sendException = ex;
                }

                var attemptDurationMs = (long)(DateTime.UtcNow - attemptStartedAt).TotalMilliseconds;
                if (sendException != null)
                {
                    var (sendMsg, sendCode) = ClassifyTransportException(sendException, callerCancellation.IsCancellationRequested);
                    terminalError = sendMsg;
                    terminalErrorCode = (sendException as TaskExecutionAdmissionException)?.Code ?? (sendCode switch
                    {
                        499 => "CANCELLED",
                        504 => "TIMEOUT",
                        502 => "NETWORK_ERROR",
                        _ => "GATEWAY_ERROR"
                    });
                    terminalStatusCode = sendCode;
                    authorizationRejectedBeforeSend = sendException is TaskExecutionAdmissionException
                        && providerAttempts.All(attempt => attempt.ReachedProvider == false);
                    _logger.LogWarning(sendException,
                        "[LlmGateway] HttpClient.SendAsync 失败 status={Code} model={Model}",
                        sendCode, resolution.ActualModel);
                    RecordTransportFailure(providerAttempts, sendException, sendCode, attemptDurationMs, sendMsg);
                    if (sendException is not TaskExecutionAdmissionException && !IsConfirmedNotSent(sendException))
                        terminalErrorCode = OutcomeUnknownErrorCode;
                    if (sendException is not TaskExecutionAdmissionException && !callerCancellation.IsCancellationRequested
                        && HasTrackedHealthRoute(resolution))
                        await RecordRecoveryFailureAsync(resolution, ct);
                    if (!ct.IsCancellationRequested && !firstByteDeadline.IsCancellationRequested
                        && attemptIndex < retryResolutions.Count - 1 && IsConfirmedNotSent(sendException))
                    {
                        if (providerLease is not null)
                        {
                            await providerLease.DisposeAsync();
                            providerLease = null;
                        }
                        AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                            $"previous candidate failed with transport status {sendCode}");
                        continue;
                    }
                    break;
                }

                if (rawResponse!.IsSuccessStatusCode)
                {
                    if (!string.IsNullOrWhiteSpace(resolution.OfferingId))
                    {
                        await _modelResolver.RecordOfferingLatencyAsync(resolution.OfferingId, attemptDurationMs, ct);
                    }
                    CompleteLastSendAttempt(providerAttempts, (int)rawResponse.StatusCode, attemptDurationMs, null);
                    break;
                }

                string errorBody;
                try { errorBody = await rawResponse.Content.ReadAsStringAsync(firstByteDeadline.Token); }
                catch (Exception ex)
                {
                    var (message, status) = ClassifyTransportException(ex, callerCancellation.IsCancellationRequested);
                    RecordTransportFailure(providerAttempts, ex, status, attemptDurationMs, message);
                    terminalError = message;
                    terminalErrorCode = OutcomeUnknownErrorCode;
                    terminalStatusCode = status;
                    break;
                }
                var errorMsg = TryExtractErrorMessage(errorBody) ?? $"HTTP {(int)rawResponse.StatusCode}";
                CaptureBillingAlert(billingAlerts, resolution, (int)rawResponse.StatusCode, errorBody);
                terminalError = GatewayBillingFailure.Classify((int)rawResponse.StatusCode, errorBody)?.UserMessage ?? errorMsg;
                terminalErrorCode = GatewayBillingFailure.Classify((int)rawResponse.StatusCode, errorBody)?.Code ?? (IsAmbiguousProviderStatus((int)rawResponse.StatusCode) ? OutcomeUnknownErrorCode : "LLM_ERROR");
                terminalStatusCode = (int)rawResponse.StatusCode;
                CompleteLastSendAttempt(providerAttempts, (int)rawResponse.StatusCode, attemptDurationMs, errorMsg);

                if (!ct.IsCancellationRequested && !firstByteDeadline.IsCancellationRequested
                    && await TryFailoverPocketOnBillingFailureAsync(
                        resolution, (int)rawResponse.StatusCode, errorBody, request.Context?.TenantId, logId, ct))
                {
                    if (providerLease is not null)
                    {
                        await providerLease.DisposeAsync();
                        providerLease = null;
                    }
                    AddPendingProviderAttempt(
                        providerAttempts,
                        resolution,
                        gatewayTransport,
                        $"pocket quota exhausted with HTTP {(int)rawResponse.StatusCode}, switched to pocket #{resolution.PocketSlot}");
                    rawResponse.Dispose();
                    rawResponse = null;
                    attemptIndex--;
                    continue;
                }

                if (HasTrackedHealthRoute(resolution))
                    await _modelResolver.RecordFailureAsync(resolution, ct);

                ExcludeRateLimitedProvider(retryResolutions, attemptIndex, (int)rawResponse.StatusCode);
                if (!ct.IsCancellationRequested && !firstByteDeadline.IsCancellationRequested
                    && attemptIndex < retryResolutions.Count - 1
                    && !IsContentPolicyDenial((int)rawResponse.StatusCode, errorBody)
                    && (ShouldRetryProviderStatus((int)rawResponse.StatusCode)
                        || GatewayBillingFailure.Classify((int)rawResponse.StatusCode, errorBody) is not null))
                {
                    if (providerLease is not null)
                    {
                        await providerLease.DisposeAsync();
                        providerLease = null;
                    }
                    NotifyUpstreamFailoverViaBark(
                        request.Context?.TenantId,
                        resolution,
                        retryResolutions[attemptIndex + 1],
                        (int)rawResponse.StatusCode,
                        logId);
                    AddPendingProviderAttempt(providerAttempts, retryResolutions[attemptIndex + 1], gatewayTransport,
                        $"previous candidate failed with HTTP {(int)rawResponse.StatusCode}");
                    rawResponse.Dispose();
                    rawResponse = null;
                    continue;
                }

                NotifyPoolAllUnavailableViaBarkIfApplicable(
                    request.Context?.TenantId,
                    resolution,
                    request.AppCallerCode,
                    (int)rawResponse.StatusCode,
                    errorMsg,
                    logId,
                    allCandidatesExhausted: attemptIndex >= retryResolutions.Count - 1);
                break;
            }

            if (rawResponse == null || !rawResponse.IsSuccessStatusCode)
            {
                await FinishFailedRecoveryLogAsync(logId, resolution, providerAttempts,
                    terminalStatusCode ?? 504, terminalError ?? "流式请求失败", startedAt);
                if (terminalStatusCode.HasValue && GatewayBillingFailure.Classify(terminalStatusCode, terminalError, terminalErrorCode) is { } terminalBilling)
                {
                    await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, terminalBilling.Code,
                        terminalBilling.UserMessage, resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                        resolution.ActualModel, _logger, billingAlerts);
                    var qMsg = terminalBilling.UserMessage;
                    yield return GatewayStreamChunk.Fail(
                        qMsg,
                        terminalBilling.Code,
                        resolution.ToGatewayResolution(billingAlerts));
                    yield break;
                }
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, null, null, null, null, _logger, billingAlerts);
                yield return authorizationRejectedBeforeSend
                    ? new GatewayStreamRejectedBeforeSend
                    {
                        Type = GatewayChunkType.Error, Error = terminalError ?? "流式请求失败", ErrorCode = terminalErrorCode,
                        Resolution = resolution.ToGatewayResolution(billingAlerts),
                    }
                    : GatewayStreamChunk.Fail(terminalError ?? "流式请求失败", terminalErrorCode ?? "LLM_ERROR",
                        resolution.ToGatewayResolution(billingAlerts));
                yield break;
            }

            using var response = rawResponse;
            var finalResolution = resolution;
            var finalGatewayResolution = gatewayResolution ?? finalResolution?.ToGatewayResolution(billingAlerts);
            if (finalResolution == null || finalGatewayResolution == null)
            {
                if (logId != null)
                    _logWriter?.MarkError(logId, "流式请求缺少最终路由信息", 500);
                yield return GatewayStreamChunk.Fail("流式请求缺少最终路由信息");
                yield break;
            }

            // 发送开始块（包含调度信息）
            await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, null, null, null, null, _logger, billingAlerts);
            yield return GatewayStreamChunk.Start(finalGatewayResolution);

            // 6. 读取流式响应
            Stream? responseStream = null;
            Exception? streamOpenException = null;
            try { responseStream = await response.Content.ReadAsStreamAsync(firstByteDeadline.Token); }
            catch (Exception ex) { streamOpenException = ex; }
            if (streamOpenException is not null)
            {
                var (message, status) = ClassifyTransportException(streamOpenException, callerCancellation.IsCancellationRequested);
                RecordTransportFailure(providerAttempts, streamOpenException, status,
                    (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, message);
                await FinishFailedRecoveryLogAsync(logId, finalResolution, providerAttempts, status, message, startedAt);
                yield return GatewayStreamChunk.Fail(OutcomeUnknownMessage, OutcomeUnknownErrorCode, finalGatewayResolution);
                yield break;
            }
            using var stream = responseStream!;
            using var reader = new StreamReader(stream);
            var sseReader = new SseEventReader(reader);

            string? finishReason = null;
            var thinkingBuilder = new StringBuilder(); // 记录思考过程（用于日志）
            var thinkTagStripper = new ThinkTagStripper(captureThinking: true); // 始终捕获 <think> 内容
            var thinkingStarted = false; // 调试：标记思考是否已开始
            var contentStarted = false;  // 调试：标记正文是否已开始

            // 转发已返回的思考与主动要求上游输出思考独立；Intent 始终不转发。
            var forwardThinking = IsThinkingEffective(
                request.IncludeThinking || request.ForwardAvailableThinking, request.ModelType);

            // 6.1 手工迭代 SSE 读取器，把 MoveNextAsync 的传输层异常（上游中途断连、读超时等）
            //     转成日志 MarkError + Fail chunk；否则异常冒泡出 StreamAsync，日志保持 running，
            //     Watchdog 5 分钟后兜底成 "TIMEOUT"，真实原因丢失。
            using var streamReadCts = CancellationTokenSource.CreateLinkedTokenSource(firstByteDeadline.Token);
            await using var eventEnum = sseReader.ReadEventsAsync(streamReadCts.Token)
                .GetAsyncEnumerator(streamReadCts.Token);
            bool streamAborted = false;
            string? streamAbortMsg = null;
            int? streamAbortCode = null;
            string? serviceTier = null;
            bool terminalUsageDrainStarted = false;
            bool protocolCompleted = false;

            while (true)
            {
                bool hasNext;
                string data = string.Empty;
                Exception? readException = null;
                try
                {
                    hasNext = await eventEnum.MoveNextAsync();
                    if (hasNext)
                    {
                        data = eventEnum.Current;
                    }
                }
                catch (Exception ex)
                {
                    readException = ex;
                    hasNext = false;
                }

                if (readException != null)
                {
                    // OpenAI 的流式 usage 是 finish_reason 之后的独立末帧。终止帧已经完整时，
                    // 只给这条可选末帧一个很短的读取窗口；窗口耗尽仍按成功收口，不能把
                    // “上游不发 [DONE] / 不关闭连接”重新变成长时间挂起。调用方主动取消则
                    // 仍走下面的真实中断语义，不能被内部 drain 超时吞掉。
                    if (terminalUsageDrainStarted
                        && !ct.IsCancellationRequested
                        && readException is OperationCanceledException
                        && streamReadCts.IsCancellationRequested)
                    {
                        break;
                    }

                    var (readMsg, readCode) = ClassifyTransportException(readException, callerCancellation.IsCancellationRequested);
                    _logger.LogWarning(readException,
                        "[LlmGateway] 流式读取中断 status={Code} model={Model} firstByteAt={FirstByteAt}",
                        readCode, finalResolution.ActualModel, firstByteAt);
                    streamAborted = true;
                    streamAbortMsg = readMsg;
                    streamAbortCode = readCode;
                    break;
                }

                if (!hasNext) break;

                // 解析 SSE 数据
                GatewayStreamChunk? chunk;
                try
                {
                    chunk = adapter!.ParseStreamChunk(data);
                    serviceTier = LlmCostEvidence.ReadServiceTier(data) ?? serviceTier;
                }
                catch (Exception parseEx)
                {
                    // Adapter 解析失败（JSON 异常等），记录错误但不中断流
                    var dataPreview = data.Length > 200 ? data[..200] + "..." : data;
                    _logger.LogWarning(parseEx, "[LlmGateway] ParseStreamChunk 异常, data: {DataPreview}", dataPreview);
                    continue;
                }
                if (chunk == null)
                {
                    continue;
                }

                if (chunk.Type == GatewayChunkType.Error)
                {
                    streamAborted = true;
                    streamAbortMsg = chunk.Error ?? "上游流返回错误";
                    streamAbortCode = 502;
                    break;
                }
                if (chunk.Type == GatewayChunkType.Done) protocolCompleted = true;

                // 空角色帧、注释和用量元数据不是首个可用输出，不能靠心跳延长首字期限。
                if (firstByteAt is null && (!string.IsNullOrEmpty(chunk.Content)
                    || chunk.ToolCallDelta is { Count: > 0 }
                    || chunk.Type == GatewayChunkType.Done || !string.IsNullOrEmpty(chunk.FinishReason)))
                {
                    firstByteAt = DateTime.UtcNow;
                    firstByteDeadline.CancelAfter(Timeout.InfiniteTimeSpan);
                    if (logId is not null) _logWriter?.MarkFirstByte(logId, firstByteAt.Value);
                }

                // finish_reason 之后只接受标准 usage 末帧。正文、工具调用等终止后增量不再
                // 进入业务流，避免为补账改变既有输出或背压语义。
                if (terminalUsageDrainStarted)
                {
                    if (chunk.TokenUsage != null)
                    {
                        tokenUsage = MergeStreamUsage(tokenUsage, chunk.TokenUsage);
                        break;
                    }
                    continue;
                }

                // 函数调用增量（ToolCall）：透传给调用方（OpenApiController 转 OpenAI SSE delta.tool_calls）
                // + 按 index 累积入日志。ToolCall chunk 无 Content，不会走下面的文本分支，必须显式处理。
                if (chunk.Type == GatewayChunkType.ToolCall)
                {
                    if (chunk.ToolCallDelta != null)
                    {
                        AccumulateToolCallDeltas(toolCallAccum, chunk.ToolCallDelta);
                        yield return chunk;
                    }
                    continue;
                }

                // Thinking 类型来自上游单独返回的推理字段。
                if (chunk.Type == GatewayChunkType.Thinking)
                {
                    if (!thinkingStarted)
                    {
                        thinkingStarted = true;
                        _logger.LogInformation("[LlmGateway] 思考开始。AppCallerCode: {AppCallerCode}", request.AppCallerCode);
                    }
                    if (!string.IsNullOrEmpty(chunk.Content))
                    {
                        thinkingBuilder.Append(chunk.Content); // 日志始终记录，无论是否透传
                    }
                    if (forwardThinking)
                    {
                        yield return chunk;
                    }
                    continue;
                }

                if (!string.IsNullOrEmpty(chunk.Content) && chunk.Type == GatewayChunkType.Text)
                {
                    if (!contentStarted)
                    {
                        contentStarted = true;
                        _logger.LogInformation("[LlmGateway] 正文开始。AppCallerCode: {AppCallerCode}", request.AppCallerCode);
                    }
                    // 通过 ThinkTagStripper 过滤 <think>...</think> 标签
                    var stripped = thinkTagStripper.Process(chunk.Content);

                    // <think> 标签内容：日志始终记录，按请求转发
                    var capturedThink = thinkTagStripper.PopCapturedThinking();
                    if (!string.IsNullOrEmpty(capturedThink))
                    {
                        thinkingBuilder.Append(capturedThink);
                        if (forwardThinking)
                        {
                            yield return GatewayStreamChunk.Thinking(capturedThink);
                        }
                    }

                    if (!string.IsNullOrEmpty(stripped))
                    {
                        textBuilder.Append(stripped);
                        yield return GatewayStreamChunk.Text(stripped);
                    }
                }
                else if (!string.IsNullOrEmpty(chunk.Content))
                {
                    textBuilder.Append(chunk.Content);
                    yield return chunk;
                }

                if (!string.IsNullOrEmpty(chunk.FinishReason))
                {
                    finishReason = chunk.FinishReason;
                }

                if (chunk.TokenUsage != null)
                {
                    tokenUsage = MergeStreamUsage(tokenUsage, chunk.TokenUsage);
                }

                // OpenAI 标准流会在 finish_reason 之后再发一条 choices=[] 的 usage 末帧；
                // 部分兼容上游则既不发 usage/[DONE]，也不关闭连接。已有 usage 时直接收口，
                // 否则进入有界 drain：拿到 usage/[DONE]/EOF 就结束，超时也按成功收口。
                if (!string.IsNullOrEmpty(finishReason))
                {
                    if (tokenUsage != null)
                    {
                        break;
                    }

                    terminalUsageDrainStarted = true;
                    streamReadCts.CancelAfter(TerminalUsageDrainTimeout);
                }
            }

            // EOF/空响应不是成功证据。未收到协议终止帧时即使 0 token 也不能重放。
            if (!streamAborted && string.IsNullOrEmpty(finishReason) && !protocolCompleted && !sseReader.Completed)
            {
                streamAborted = true;
                streamAbortMsg = "上游流在完成信号前结束";
                streamAbortCode = 502;
            }

            // 6.2 流被迫中断时，把真实错误落进日志并推 Fail chunk 出去。
            //     这条路径必须在 Watchdog 扫到之前写，否则 error 会被覆盖成 "TIMEOUT"。
            if (streamAborted)
            {
                RecordTransportFailure(providerAttempts, new IOException(streamAbortMsg), streamAbortCode ?? 502,
                    (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, streamAbortMsg!);
                await FinishFailedRecoveryLogAsync(logId, finalResolution, providerAttempts, streamAbortCode ?? 502,
                    streamAbortMsg!, startedAt, textBuilder.ToString(), thinkingBuilder.ToString(), tokenUsage, serviceTier);
                if (HasTrackedHealthRoute(finalResolution) && !callerCancellation.IsCancellationRequested)
                    await RecordRecoveryFailureAsync(finalResolution, ct);
                yield return GatewayStreamChunk.Fail(OutcomeUnknownMessage, OutcomeUnknownErrorCode, finalGatewayResolution);
                yield break;
            }

            // 刷新 ThinkTagStripper 缓冲区
            var flushed = thinkTagStripper.Flush();
            if (!string.IsNullOrEmpty(flushed))
            {
                textBuilder.Append(flushed);
                yield return GatewayStreamChunk.Text(flushed);
            }

            // 记录思考过程（如果有）
            if (thinkingBuilder.Length > 0)
            {
                _logger.LogDebug(
                    "[LlmGateway] 模型思考过程（{ThinkingChars} 字符）。AppCallerCode: {AppCallerCode}, Model: {Model}",
                    thinkingBuilder.Length,
                    request.AppCallerCode,
                    resolution?.ActualModel);
            }

            // 7. 更新健康状态与到期口袋充值试探确认（仅在流式协议完整结束且无流内错误后提交恢复）
            await CommitPocketRefillTrialIfNeededAsync(finalResolution, request.Context?.TenantId, ct);
            if (resolution is not null && HasTrackedHealthRoute(resolution))
            {
                await _modelResolver.RecordSuccessAsync(finalResolution, ct);
            }

            // 8. 在完成块之前写入终态、用量及费用证据。兼容入口收到 Done 就会
            // 结束枚举并 DisposeAsync，不能依赖消费者继续 MoveNext 才完成审计。
            var endedAt = DateTime.UtcNow;
            var durationMs = (long)(endedAt - startedAt).TotalMilliseconds;
            var assembledText = textBuilder.ToString();

            // 调试：如果没有拼接到内容，记录警告
            if (string.IsNullOrEmpty(assembledText) && tokenUsage?.OutputTokens > 0)
            {
                _logger.LogWarning(
                    "[LlmGateway] 流式响应 OutputTokens={OutputTokens} 但 AssembledText 为空，" +
                    "可能是 SSE 格式不兼容。AppCallerCode: {AppCallerCode}, Model: {Model}",
                    tokenUsage.OutputTokens,
                    request.AppCallerCode,
                    resolution?.ActualModel);
            }

            var assembledThinking = thinkingBuilder.ToString();
            var assembledToolCalls = BuildAccumulatedToolCalls(toolCallAccum);
            await FinishStreamLogAsync(
                logId, assembledText, assembledThinking, tokenUsage, durationMs, assembledToolCalls,
                finishReason, finalResolution, gatewayTransport, ct, providerAttempts,
                LlmCostEvidence.BuildSafeResponseHeaders(response, "text/event-stream"), serviceTier);

            // 9. 审计已完成，消费者可以在此安全结束枚举。
            yield return GatewayStreamChunk.Done(finishReason, tokenUsage);
        }
        finally
        {
            if (providerLease is not null)
                await providerLease.DisposeAsync();
        }
    }

    private static GatewayTokenUsage MergeStreamUsage(GatewayTokenUsage? previous, GatewayTokenUsage next)
    {
        if (previous is null) return next;
        // Counts are cumulative snapshots, not increments. A final Claude event
        // omits input/cache counts supplied by message_start; retain those values.
        return new GatewayTokenUsage
        {
            InputTokens = next.InputTokens ?? previous.InputTokens,
            OutputTokens = next.OutputTokens ?? previous.OutputTokens,
            ReasoningTokens = next.ReasoningTokens ?? previous.ReasoningTokens,
            CacheCreationInputTokens = next.CacheCreationInputTokens ?? previous.CacheCreationInputTokens,
            CacheReadInputTokens = next.CacheReadInputTokens ?? previous.CacheReadInputTokens,
            CacheCreationCountedInsideInput = next.CacheCreationInputTokens.HasValue
                ? next.CacheCreationCountedInsideInput : previous.CacheCreationCountedInsideInput,
            Source = next.Source == "missing" ? previous.Source : next.Source,
        };
    }

    private Task<GatewayProviderConcurrencyAdmission> AcquireProviderConcurrencyAsync(
        string? tenantId,
        ModelResolutionResult resolution,
        int timeoutSeconds,
        CancellationToken ct)
        => _concurrencyCoordinator is null
            ? Task.FromResult(GatewayProviderConcurrencyAdmission.Allow())
            : _concurrencyCoordinator.AcquireAsync(
                string.IsNullOrWhiteSpace(tenantId) ? _internalTenantId : tenantId,
                resolution,
                timeoutSeconds,
                ct);

    private static bool HasTrackedHealthRoute(ModelResolutionResult resolution)
        => !string.IsNullOrWhiteSpace(resolution.ModelGroupId)
           || !string.IsNullOrWhiteSpace(resolution.OfferingId);

    private static string ProviderAdmissionMessage(string errorCode)
        => string.Equals(errorCode, "PROVIDER_RATE_LIMIT_EXHAUSTED", StringComparison.Ordinal)
            ? "上游 Offering 已达到每分钟速率上限"
            : "上游平台、模型或 Offering 已达到最大并发";

    private static string BuildEndpointFromPath(string apiUrl, string endpointPath)
    {
        var baseUrl = apiUrl.TrimEnd('/');
        endpointPath = endpointPath.Trim();
        var hasVersionSuffix = System.Text.RegularExpressions.Regex.IsMatch(
            baseUrl, @"/(api/)?v\d+$", System.Text.RegularExpressions.RegexOptions.IgnoreCase);

        if (hasVersionSuffix)
        {
            if (endpointPath.StartsWith("/v1/", StringComparison.OrdinalIgnoreCase))
                endpointPath = endpointPath[3..];
            else if (endpointPath.StartsWith("v1/", StringComparison.OrdinalIgnoreCase))
                endpointPath = endpointPath[2..];
            return $"{baseUrl}{(endpointPath.StartsWith('/') ? "" : "/")}{endpointPath}";
        }

        if (System.Text.RegularExpressions.Regex.IsMatch(
                endpointPath, @"^/?v\d+", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            return $"{baseUrl}{(endpointPath.StartsWith('/') ? "" : "/")}{endpointPath}";

        return $"{baseUrl}/v1{(endpointPath.StartsWith('/') ? "" : "/")}{endpointPath}";
    }

    private static string BuildOfferingEndpoint(string apiUrl, string endpointPath)
    {
        var baseUri = new Uri($"{apiUrl.TrimEnd('/')}/", UriKind.Absolute);
        endpointPath = endpointPath.Trim();
        if (endpointPath.StartsWith('/'))
            return $"{baseUri.Scheme}://{baseUri.Authority}{endpointPath}";

        return $"{apiUrl.TrimEnd('/')}/{endpointPath.TrimStart('/')}";
    }

    /// <inheritdoc />
    public async Task<GatewayRawResponse> SendRawWithResolutionAsync(
        GatewayRawRequest request,
        GatewayModelResolution resolution,
        CancellationToken ct = default)
    {
        _invocationAuthority?.AssertAuthorized(request.AppCallerCode, request.Context);
        _invocationAuthority?.AssertRawTarget(request, resolution);
        if (request.AppCallerCode == AppCallerRegistry.McpSpeech.Synthesize && string.IsNullOrWhiteSpace(request.Context?.UserId))
            return GatewayRawResponse.Fail("SPEECH_USER_REQUIRED", "无法确认语音使用者，已停止生成。", 401);
        if (!TryValidateAppCaller(request.AppCallerCode, request.ModelType, out var error))
            return GatewayRawResponse.Fail(InvalidAppCallerErrorCode, error, 400);

        if (!resolution.Success || string.IsNullOrWhiteSpace(resolution.ActualModel))
            return GatewayRawResponse.Fail(resolution.FailureCode ?? "MODEL_NOT_FOUND",
                resolution.ErrorMessage ?? "未找到可用模型", GatewayRouteFailure.HttpStatusCode(resolution.FailureCode));

        if (!string.IsNullOrWhiteSpace(request.RequiredLogicalModelPublicId)
            && !GatewayLogicalModelIdentity.Accepts(request.RequiredLogicalModelPublicId,
                resolution.LogicalModelPublicId, resolution.AcceptedModelAliases))
        {
            return GatewayRawResponse.Fail(
                "LOGICAL_MODEL_RESOLUTION_MISMATCH",
                $"逻辑模型 {request.RequiredLogicalModelPublicId.Trim()} 未能在当前租户与 appCaller 下解析，已拒绝退回其他模型池。",
                409);
        }


        if (!string.IsNullOrWhiteSpace(request.RequiredOfferingId)
            && !string.Equals(
                request.RequiredOfferingId.Trim(),
                resolution.OfferingId?.Trim(),
                StringComparison.Ordinal))
        {
            return GatewayRawResponse.Fail(
                "OFFERING_RESOLUTION_MISMATCH",
                "异步任务原上游路由无法恢复，请重新生成",
                409);
        }

        try
        {
            request = NormalizeImageInputs(request);
        }
        catch (ImageInputException ex)
        {
            // 输入拒绝不触发 Provider 调用、故障切换或健康降级。
            return GatewayRawResponse.Fail(ImageInputNormalizer.ErrorCode, ex.Message, 400);
        }

        // 将 GatewayModelResolution 转回 ModelResolutionResult 以复用内部执行逻辑
        // GatewayModelResolution 已包含 ApiKey / ExchangeAuthScheme / ExchangeTransformerConfig
        var internalResolution = RestoreRawResolution(resolution);
        var startedAt = DateTime.UtcNow;
        using var deadline = CreateRequestDeadline(ct, request.TimeoutSeconds);
        return await ExecuteRawWithResolutionAsync(request, internalResolution, startedAt, deadline.Token,
            callerCancellation: ct);
    }

    private static ModelResolutionResult RestoreRawResolution(GatewayModelResolution resolution)
        => new()
        {
            LogicalModelId = resolution.LogicalModelId,
            LogicalModelPublicId = resolution.LogicalModelPublicId,
            AcceptedModelAliases = [.. resolution.AcceptedModelAliases],
            OfferingId = resolution.OfferingId,
            OfferingTargetKind = resolution.OfferingTargetKind,
            OfferingRateLimitPerMinute = resolution.OfferingRateLimitPerMinute,
            OfferingMaxConcurrency = resolution.OfferingMaxConcurrency,
            OfferingEndpointPath = resolution.OfferingEndpointPath,
            Success = resolution.Success,
            ErrorMessage = resolution.ErrorMessage,
            // 结构化失败原因必须一起回灌，否则跨进程回来只剩自由文本，
            // 应用层又会把所有失败包装成同一个「不可用」。
            FailureCode = resolution.FailureCode,
            FailureStage = resolution.FailureStage,
            FailureAppCallerCode = resolution.FailureAppCallerCode,
            FailureLogicalModelPublicId = resolution.FailureLogicalModelPublicId,
            FailureOfferingId = resolution.FailureOfferingId,
            FailureModelPoolId = resolution.FailureModelPoolId,
            ResolutionType = resolution.ResolutionType,
            ExpectedModel = resolution.ExpectedModel,
            ActualModel = resolution.ActualModel,
            ActualPlatformId = resolution.ActualPlatformId,
            ActualPlatformName = resolution.ActualPlatformName,
            PlatformType = resolution.PlatformType,
            Protocol = resolution.Protocol ?? string.Empty,
            ApiUrl = resolution.ApiUrl,
            ApiKey = resolution.ApiKey,
            UpstreamProxy = resolution.UpstreamProxy,
            ModelGroupId = resolution.ModelGroupId,
            ModelGroupName = resolution.ModelGroupName,
            ModelGroupCode = resolution.ModelGroupCode,
            ModelPriority = resolution.ModelPriority,
            HealthStatus = resolution.HealthStatus,
            PlatformMaxConcurrency = resolution.PlatformMaxConcurrency,
            ModelMaxConcurrency = resolution.ModelMaxConcurrency,
            IsFallback = resolution.IsFallback,
            FallbackReason = resolution.FallbackReason,
            OriginalPoolId = resolution.OriginalPoolId,
            OriginalPoolName = resolution.OriginalPoolName,
            OriginalModels = resolution.OriginalModels?.Select(m => new OriginalModelInfo
            {
                ModelId = m.ModelId,
                PlatformId = m.PlatformId,
                HealthStatus = m.HealthStatus,
                IsAvailable = m.IsAvailable,
                ConsecutiveFailures = m.ConsecutiveFailures
            }).ToList(),
            IsExchange = resolution.IsExchange,
            ExchangeId = resolution.ExchangeId,
            ExchangeName = resolution.ExchangeName,
            ExchangeTransformerType = resolution.ExchangeTransformerType,
            ExchangeAuthScheme = resolution.ExchangeAuthScheme,
            ExchangeTransformerConfig = resolution.ExchangeTransformerConfig,
            SupportsFunctionCalling = resolution.SupportsFunctionCalling,
            SupportsVision = resolution.SupportsVision,
            SupportsImageGeneration = resolution.SupportsImageGeneration,
            SupportsThinking = resolution.SupportsThinking,
            SupportsStructuredOutput = resolution.SupportsStructuredOutput,
            SupportsLogprobs = resolution.SupportsLogprobs,
            SupportsParallelToolCalls = resolution.SupportsParallelToolCalls,
            ParameterCapabilities = resolution.ParameterCapabilities,
            InputPricePerMillion = resolution.InputPricePerMillion,
            OutputPricePerMillion = resolution.OutputPricePerMillion,
            CachedInputPricePerMillion = resolution.CachedInputPricePerMillion,
            CacheWritePricePerMillion = resolution.CacheWritePricePerMillion,
            PricePerCall = resolution.PricePerCall,
            PriceCurrency = resolution.PriceCurrency,
            PriceSource = resolution.PriceSource,
            PriceObservedAt = resolution.PriceObservedAt,
            RetryCandidates = resolution.RetryCandidates,
            PocketGroupId = resolution.PocketGroupId,
            PocketGroupName = resolution.PocketGroupName,
            PocketSlot = resolution.PocketSlot,
            PocketKeyFingerprint = resolution.PocketKeyFingerprint,
            PocketKeyVersion = resolution.PocketKeyVersion,
            PocketIsRefillTrial = resolution.PocketIsRefillTrial,
            BackupPockets = resolution.BackupPockets is { Count: > 0 } ? [.. resolution.BackupPockets] : null
        };

    /// <inheritdoc />
    public Task<GatewayRawResponse> TestUpstreamProfileAsync(
        GatewayUpstreamProfileTestRequest request,
        CancellationToken ct = default)
    {
        _invocationAuthority?.AssertAuthorized(request.AppCallerCode, request.Context);
        if (!TryValidateAppCaller(request.AppCallerCode, ModelTypes.Chat, out var error))
            return Task.FromResult(GatewayRawResponse.Fail(InvalidAppCallerErrorCode, error, 400));

        var protocol = NormalizeProfileTestProtocol(request.Protocol);
        var baseUrl = request.BaseUrl.TrimEnd('/');
        var profileId = string.IsNullOrWhiteSpace(request.ProfileId)
            ? "runtime-profile-test"
            : request.ProfileId.Trim();
        var profileName = string.IsNullOrWhiteSpace(request.ProfileName)
            ? "Runtime profile test"
            : request.ProfileName.Trim();
        var sourceContext = request.Context;

        var resolution = new GatewayModelResolution
        {
            Success = true,
            ResolutionType = "DirectModel",
            ExpectedModel = request.Model,
            ActualModel = request.Model,
            ActualPlatformId = profileId,
            ActualPlatformName = profileName,
            PlatformType = protocol,
            Protocol = protocol,
            ResolutionReason = "infra-agent-runtime-profile-test",
            ApiUrl = baseUrl,
            ApiKey = request.ApiKey
        };

        var rawRequest = new GatewayRawRequest
        {
            AppCallerCode = request.AppCallerCode,
            ModelType = ModelTypes.Chat,
            ExpectedModel = request.Model,
            RequestBody = new JsonObject
            {
                ["model"] = request.Model,
                ["max_tokens"] = 8,
                ["stream"] = false,
                ["messages"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["content"] = "Reply with ok."
                    }
                }
            },
            TimeoutSeconds = Math.Clamp(request.TimeoutSeconds, 5, 120),
            ExtraHeaders = new Dictionary<string, string>
            {
                ["User-Agent"] = "prd-agent-runtime-profile-test/1.0"
            },
            Context = new GatewayRequestContext
            {
                TenantId = sourceContext?.TenantId,
                TeamId = sourceContext?.TeamId,
                ServiceKeyId = sourceContext?.ServiceKeyId,
                ClientCode = sourceContext?.ClientCode,
                Environment = sourceContext?.Environment,
                ServiceKeyPrefix = sourceContext?.ServiceKeyPrefix,
                RequestId = string.IsNullOrWhiteSpace(request.RequestId)
                    ? Guid.NewGuid().ToString("N")
                    : request.RequestId.Trim(),
                SessionId = sourceContext?.SessionId,
                RunId = sourceContext?.RunId,
                TaskPermitId = sourceContext?.TaskPermitId,
                TaskLeaseRunId = sourceContext?.TaskLeaseRunId,
                TaskLeaseOwnerHash = sourceContext?.TaskLeaseOwnerHash,
                TaskLeaseFence = sourceContext?.TaskLeaseFence,
                ExecutionOrigin = sourceContext?.ExecutionOrigin,
                TriggerCredentialId = sourceContext?.TriggerCredentialId,
                TriggerActorUserId = sourceContext?.TriggerActorUserId,
                SourceDeployment = sourceContext?.SourceDeployment,
                SourceTask = sourceContext?.SourceTask,
                GroupId = sourceContext?.GroupId,
                UserId = string.IsNullOrWhiteSpace(request.UserId) ? sourceContext?.UserId : request.UserId,
                ViewRole = sourceContext?.ViewRole,
                DocumentChars = sourceContext?.DocumentChars,
                DocumentHash = sourceContext?.DocumentHash,
                QuestionText = "[Runtime Profile Test] Reply with ok.",
                SystemPromptChars = sourceContext?.SystemPromptChars,
                SystemPromptText = sourceContext?.SystemPromptText,
                ImageReferences = sourceContext?.ImageReferences,
                GatewayTransport = sourceContext?.GatewayTransport,
                SourceSystem = sourceContext?.SourceSystem,
                IngressProtocol = sourceContext?.IngressProtocol,
                AppCallerTitle = sourceContext?.AppCallerTitle,
                ModelPolicy = sourceContext?.ModelPolicy,
                ModelPoolId = sourceContext?.ModelPoolId,
                ParameterPolicy = sourceContext?.ParameterPolicy,
                DroppedParameters = sourceContext?.DroppedParameters,
                IsHealthProbe = sourceContext?.IsHealthProbe,
            }
        };

        return SendRawWithResolutionAsync(rawRequest, resolution, ct);
    }

    private sealed record RawHttpRequestBuildResult(
        HttpRequestMessage HttpRequest,
        string Endpoint,
        string RequestBodyForLog,
        bool IsExchange,
        string? VideoModelForLog);

    private GatewayRawResponse? TryBuildRawHttpRequest(
        GatewayRawRequest request,
        ModelResolutionResult resolution,
        out RawHttpRequestBuildResult? result)
    {
        result = null;
        var isExchange = resolution.IsExchange;
        var adapter = isExchange ? null : GetAdapterForResolution(resolution);
        string endpoint;

        if (isExchange)
        {
            endpoint = ResolveEndpointTemplate(resolution.ApiUrl!, resolution.ActualModel);
        }
        else if (string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath ?? request.EndpointPath))
        {
            endpoint = adapter?.BuildEndpoint(resolution.ApiUrl!, request.ModelType)
                ?? $"{resolution.ApiUrl!.TrimEnd('/')}/v1/chat/completions";
        }
        else
        {
            endpoint = string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath)
                ? BuildEndpointFromPath(resolution.ApiUrl!, request.EndpointPath!)
                : BuildOfferingEndpoint(resolution.ApiUrl!, resolution.OfferingEndpointPath);
        }

        HttpRequestMessage httpRequest;
        string requestBodyForLog;
        string? videoModelForLog = null;

        if (isExchange)
        {
            var transformer = _transformerRegistry.Get(resolution.ExchangeTransformerType);
            if (transformer == null)
            {
                return GatewayRawResponse.Fail("EXCHANGE_TRANSFORMER_NOT_FOUND",
                    $"Exchange 转换器未找到: {resolution.ExchangeTransformerType}", 400);
            }

            var rawBody = request.RequestBody?.DeepClone() as JsonObject ?? new JsonObject();
            if (request.IsMultipart)
            {
                rawBody = ConsolidateMultipartToJson(request);
                _logger.LogInformation(
                    "[LlmGateway.Exchange] Multipart → JSON 合并完成，字段数: {FieldCount}, 文件数: {FileCount}",
                    request.MultipartFields?.Count ?? 0,
                    request.MultipartFiles?.Count ?? 0);
            }

            if (TryBuildRawCapabilityFailure(request, resolution, rawBody, out var capabilityError))
            {
                return capabilityError!;
            }

            ApplyResolvedMaxTokensCap(rawBody, resolution);
            var resolvedUrl = transformer.ResolveTargetUrl(endpoint, rawBody, resolution.ExchangeTransformerConfig);
            if (resolvedUrl != null) endpoint = resolvedUrl;

            var transformedBody = transformer.TransformRequest(rawBody, resolution.ExchangeTransformerConfig);
            videoModelForLog = ReadVideoSubmitModel(request, transformer, transformedBody);
            _logger.LogInformation(
                "[LlmGateway.Exchange] 请求转换完成\n" +
                "  Exchange: {ExchangeName}\n" +
                "  Transformer: {Transformer}\n" +
                "  TargetUrl: {TargetUrl}",
                resolution.ExchangeName, resolution.ExchangeTransformerType, endpoint);

            var jsonContent = transformedBody.ToJsonString();
            httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint);
            if (!HttpMethodAllowsEmptyBody(request.HttpMethod))
            {
                httpRequest.Content = new StringContent(jsonContent, System.Text.Encoding.UTF8, "application/json");
            }
            requestBodyForLog = jsonContent;

            var extraTransformerHeaders = transformer.GetExtraHeaders(resolution.ExchangeTransformerConfig);
            if (extraTransformerHeaders != null)
            {
                foreach (var (key, value) in extraTransformerHeaders)
                {
                    httpRequest.Headers.TryAddWithoutValidation(key, value);
                }
            }
        }
        else if (request.IsMultipart)
        {
            if (TryBuildRawCapabilityFailure(request, resolution, null, out var capabilityError))
            {
                return capabilityError!;
            }

            var multipartContent = new MultipartFormDataContent();
            multipartContent.Add(new StringContent(resolution.ActualModel ?? string.Empty), "model");

            if (request.MultipartFields != null)
            {
                foreach (var (key, value) in request.MultipartFields)
                {
                    if (key != "model")
                    {
                        multipartContent.Add(new StringContent(value?.ToString() ?? ""), key);
                    }
                }
            }

            if (request.MultipartFiles != null)
            {
                foreach (var (fieldName, fileInfo) in request.MultipartFiles)
                {
                    var fileContent = new ByteArrayContent(fileInfo.Content);
                    fileContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(fileInfo.MimeType);
                    multipartContent.Add(fileContent, NormalizeMultipartSendFieldName(fieldName), fileInfo.FileName);
                }
            }

            httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint)
            {
                Content = multipartContent
            };
            requestBodyForLog = BuildMultipartRequestBodyForLog(request, endpoint);
        }
        else
        {
            var requestBody = request.RequestBody?.DeepClone() as JsonObject ?? new JsonObject();
            var suppliedParameterNames = CaptureSuppliedParameterNames(request.Context, requestBody);
            requestBody["model"] = resolution.ActualModel;
            if (IsChatCompletionsEndpoint(endpoint))
                ApplyOpenAiChatCompletionsCompatibility(requestBody, resolution, request.Context);
            ApplyResolvedMaxTokensCap(requestBody, resolution);
            if (TryBuildRawCapabilityFailure(request, resolution, requestBody, out var capabilityError, suppliedParameterNames))
            {
                return capabilityError!;
            }

            var jsonContent = requestBody.ToJsonString();
            httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint)
            {
                Content = new StringContent(jsonContent, System.Text.Encoding.UTF8, "application/json")
            };
            requestBodyForLog = jsonContent;
        }

        if (!string.IsNullOrWhiteSpace(resolution.ApiKey))
        {
            var authScheme = isExchange
                ? resolution.ExchangeAuthScheme
                : GetDefaultAuthSchemeForResolution(resolution);
            SetAuthHeader(httpRequest, authScheme ?? "Bearer", resolution.ApiKey);
        }
        ApplyRequiredProviderHeaders(httpRequest, resolution);

        if (request.ExtraHeaders != null)
        {
            foreach (var (key, value) in request.ExtraHeaders)
            {
                httpRequest.Headers.TryAddWithoutValidation(key, value);
            }
        }

        ApplyOpenRouterAttribution(httpRequest, resolution.ApiUrl, request.AppCallerCode);

        result = new RawHttpRequestBuildResult(httpRequest, endpoint, requestBodyForLog, isExchange, videoModelForLog);
        return null;
    }

    /// <summary>专用单次候选验收的最终聊天 wire 约束；许可和金额仍由既有统一出口核验。</summary>
    public static bool IsBoundedCanaryChatWire(GatewayRawRequest request, string? offeringId, string? protocol, string? serializedBody, string? actualModel = null)
    {
        if (request.ModelType != ModelTypes.Chat || request.IsMultipart || request.CanonicalImageRequest is not null
            || string.IsNullOrWhiteSpace(offeringId) || request.RequiredOfferingId != offeringId
            || GatewayProtocolAliases.NormalizeAdapterKey(protocol) != GatewayProtocolAliases.OpenAI) return false;
        try
        {
            var tokenField = actualModel is not null && UsesCompletionTokenBudget(actualModel) ? MaxCompletionTokensField : MaxTokensField;
            var allowsReasoningNone = actualModel is not null && IsGpt56FamilyModel(actualModel);
            if (JsonNode.Parse(serializedBody ?? "") is not JsonObject body
                || body.Any(p => p.Key is not ("model" or "messages" or "stream") && p.Key != tokenField
                    && !(allowsReasoningNone && p.Key == "reasoning_effort"))
                || actualModel is not null && body["model"]?.GetValue<string>() != actualModel
                || body.ContainsKey("reasoning_effort") && (!allowsReasoningNone || body["reasoning_effort"]?.GetValue<string>() != "none")
                || body[tokenField] is not JsonValue cap || !cap.TryGetValue<int>(out var max) || max != 16
                || body["stream"] is JsonValue streaming && (!streaming.TryGetValue<bool>(out var stream) || stream)
                || body["messages"] is not JsonArray { Count: 1 } messages || messages[0] is not JsonObject message
                || message.Count != 2 || message["role"]?.GetValue<string>() != "user"
                || message["content"] is not JsonValue content || !content.TryGetValue<string>(out var text)
                || text.Length is < 1 or > 200) return false;
            return true;
        }
        catch { return false; }
    }

    internal static GatewayRawRequest RebuildCanonicalImageRequest(
        GatewayRawRequest source,
        ModelResolutionResult resolution)
    {
        var spec = source.CanonicalImageRequest!;
        var protocol = string.IsNullOrWhiteSpace(resolution.Protocol) ? resolution.PlatformType : resolution.Protocol;
        var normalizedProtocol = protocol?.Trim().ToLowerInvariant();
        if (spec.Quality is not null && (normalizedProtocol != "openai" || resolution.IsExchange
            || !resolution.ActualModel!.StartsWith("gpt-image-", StringComparison.OrdinalIgnoreCase)
            || spec.Quality is not ("low" or "medium" or "high" or "auto")))
            throw new InvalidOperationException("当前图片线路不支持所请求的质量参数，未发送请求。");
        var images = spec.Images.Select(image => ImageInputNormalizer.Read(image).DataUri).ToList();
        // 上游模型能力优先于 MAP 静态兼容表。只有存量模型尚未配置 image_size 能力时，
        // 才回退到旧适配表，避免新增模型继续依赖按名称猜测。
        var upstreamSizeControl = ImageSizeControlCapabilities.Parse(resolution.ParameterCapabilities);
        var basePrompt = ImageGenRequestBuilder.RemoveSizePromptDirective(spec.Prompt);
        string effectivePrompt;
        if (upstreamSizeControl.IsConfigured)
        {
            // 先以无尺寸指令的业务提示构建候选 wire；最终尺寸必须从候选适配器
            // 已归一化的 wire 中读取，再统一应用 field / prompt，避免两者不一致。
            effectivePrompt = basePrompt;
        }
        else
        {
            var finalRequestParams = ImageGenModelAdapterRegistry.BuildRequestParams(
                resolution.ActualModel,
                spec.Size);
            var finalAdapterConfig = ImageGenModelAdapterRegistry.TryMatch(resolution.ActualModel);
            effectivePrompt = ImageGenRequestBuilder.ApplyAdaptiveSizePrompt(
                basePrompt,
                finalRequestParams,
                finalAdapterConfig);
        }
        JsonObject? body = null;
        Dictionary<string, object>? multipartFields = null;
        Dictionary<string, (string FileName, byte[] Content, string MimeType)>? multipartFiles = null;
        var endpointPath = source.EndpointPath;
        var isMultipart = false;

        if (resolution.IsExchange)
        {
            body = new JsonObject { ["prompt"] = effectivePrompt, ["n"] = Math.Max(1, spec.Count) };
            if (!string.IsNullOrWhiteSpace(spec.Size)) body["size"] = spec.Size;
            if (images.Count > 0)
            {
                var imageUrls = new JsonArray();
                foreach (var image in images) imageUrls.Add(image);
                body["image_urls"] = imageUrls;
            }
            endpointPath = null;
        }
        else if (normalizedProtocol is "google" or "gemini" or "gemini-compatible")
        {
            var (aspectRatio, imageSize) = LLM.Adapters.GooglePlatformAdapter.ParseSizeToGoogleParams(spec.Size);
            body = LLM.Adapters.GooglePlatformAdapter.BuildGoogleRequestBody(
                resolution.ActualModel!, effectivePrompt, aspectRatio, imageSize, images, spec.MaskBase64);
            endpointPath = LLM.Adapters.GooglePlatformAdapter.BuildGoogleEndpointPath(resolution.ActualModel!);
        }
        else if (normalizedProtocol is "openrouter-image" or "openrouter-images")
        {
            body = new JsonObject
            {
                ["model"] = resolution.ActualModel,
                ["prompt"] = effectivePrompt,
                ["n"] = Math.Max(1, spec.Count),
            };
            var aspectRatio = ImageGenRequestBuilder.DeriveOpenRouterAspectRatio(spec.Size);
            if (aspectRatio != null)
            {
                body["aspect_ratio"] = aspectRatio;
            }
            if (images.Count > 0)
            {
                var inputReferences = new JsonArray();
                foreach (var image in images)
                {
                    inputReferences.Add(new JsonObject
                    {
                        ["type"] = "image_url",
                        ["image_url"] = new JsonObject { ["url"] = EnsureImageDataUri(image) }
                    });
                }
                body["input_references"] = inputReferences;
            }
            endpointPath = "images";
        }
        else if (normalizedProtocol == "openrouter"
                 || (resolution.ApiUrl?.Contains("openrouter.ai", StringComparison.OrdinalIgnoreCase) ?? false))
        {
            JsonNode userContent;
            if (images.Count == 0)
            {
                userContent = JsonValue.Create(effectivePrompt)!;
            }
            else
            {
                var content = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = effectivePrompt });
                foreach (var image in images)
                {
                    content.Add(new JsonObject
                    {
                        ["type"] = "image_url",
                        ["image_url"] = new JsonObject { ["url"] = EnsureImageDataUri(image) }
                    });
                }
                userContent = content;
            }
            body = new JsonObject
            {
                ["model"] = resolution.ActualModel,
                ["messages"] = new JsonArray(new JsonObject { ["role"] = "user", ["content"] = userContent }),
                ["modalities"] = new JsonArray("image", "text"),
            };
            var aspectRatio = ImageGenRequestBuilder.DeriveOpenRouterAspectRatio(spec.Size);
            if (aspectRatio != null)
            {
                body["image_config"] = new JsonObject { ["aspect_ratio"] = aspectRatio };
            }
            endpointPath = "chat/completions";
        }
        else
        {
            // openai 是 wire 协议；火山仍有自己的 generations JSON 图片输入契约。
            var adapterType = normalizedProtocol == "openai"
                && (string.Equals(resolution.PlatformType, "volces", StringComparison.OrdinalIgnoreCase)
                    || LLM.Adapters.ImageGenPlatformAdapterFactory.IsVolcesApi(resolution.ApiUrl))
                    ? "volces" : normalizedProtocol;
            var adapter = LLM.Adapters.ImageGenPlatformAdapterFactory.GetAdapter(
                resolution.ApiUrl, resolution.ActualModel, adapterType);
            if (images.Count == 0 || adapter.PlatformType == "volces")
            {
                var built = ImageGenRequestBuilder.BuildStandardGeneration(
                    resolution.ActualModel!,
                    effectivePrompt,
                    Math.Max(1, spec.Count),
                    spec.Size,
                    spec.ResponseFormat,
                    adapter,
                    applyAdaptiveSizePrompt: false);
                body = JsonNode.Parse(adapter.SerializeRequest(built.RequestBody))?.AsObject() ?? new JsonObject();
                // 方舟的参考图是 generations JSON 的 image 字段，不使用 OpenAI 的 edits multipart。
                if (images.Count == 1) body["image"] = images[0];
                else if (images.Count > 1)
                {
                    var references = new JsonArray();
                    foreach (var image in images) references.Add(image);
                    body["image"] = references;
                }
                endpointPath = "images/generations";
            }
            else
            {
                // 任一引用失效必须整笔拒绝，不能跳过坏图后静默用剩余图片生成。
                var decodedImages = images.Select(ImageInputNormalizer.Read).ToList();
                if (decodedImages.Count > 0)
                {
                    var effectiveSize = adapter.NormalizeSize(spec.Size);
                    var effectiveFormat = adapter.ForceUrlResponseFormat ? "url" : spec.ResponseFormat;
                    if (!ImageGenModelAdapterRegistry.SupportsResponseFormat(resolution.ActualModel)) effectiveFormat = null;
                    isMultipart = true;
                    endpointPath = "images/edits";
                    multipartFields = new Dictionary<string, object>
                    {
                        ["prompt"] = effectivePrompt,
                        ["n"] = Math.Max(1, spec.Count),
                    };
                    if (!string.IsNullOrWhiteSpace(effectiveSize)) multipartFields["size"] = effectiveSize;
                    if (!string.IsNullOrWhiteSpace(effectiveFormat)) multipartFields["response_format"] = effectiveFormat;
                    multipartFiles = new Dictionary<string, (string FileName, byte[] Content, string MimeType)>();
                    for (var index = 0; index < decodedImages.Count; index++)
                    {
                        var fieldName = decodedImages.Count == 1 ? "image" : $"image[{index}]";
                        var fileName = decodedImages[index].FileName(decodedImages.Count == 1 ? "input" : $"input-{index + 1}");
                        multipartFiles[fieldName] = (fileName, decodedImages[index].Bytes, decodedImages[index].MimeType);
                    }
                    if (!string.IsNullOrWhiteSpace(spec.MaskBase64))
                    {
                        var mask = ImageInputNormalizer.ToOpenAiMask(ImageInputNormalizer.Read(spec.MaskBase64, forMask: true));
                        multipartFiles["mask"] = (mask.FileName("mask"), mask.Bytes, mask.MimeType);
                    }
                }
            }
        }

        if (spec.Quality is not null)
        {
            if (multipartFields is not null) multipartFields["quality"] = spec.Quality;
            else if (body is not null) body["quality"] = spec.Quality;
        }
        if (upstreamSizeControl.IsConfigured)
        {
            var effectiveSize = ResolveEffectiveImageSizeFromWire(
                body,
                multipartFields,
                spec.Size,
                resolution.ActualModel);
            ApplyConfiguredImageSizeControl(body, multipartFields, upstreamSizeControl, effectiveSize);
            ApplyConfiguredSizePromptToWire(
                body,
                multipartFields,
                basePrompt,
                effectiveSize,
                upstreamSizeControl.UsePrompt);
        }

        if (!resolution.IsExchange && !string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath))
            endpointPath = resolution.OfferingEndpointPath;

        if (source.Context?.SourceTask?.StartsWith("ModelUpgradeCanaryWorker:", StringComparison.Ordinal) == true
            && (string.IsNullOrWhiteSpace(source.RequiredOfferingId) || spec.Count != 1 || spec.Size != "1024x1024"
                || spec.Quality != "low" || spec.Prompt.Length is < 1 or > 200 || spec.Images.Count != 0
                || spec.MaskBase64 is not null || isMultipart || body?["n"]?.ToString() != "1"
                || body?["size"]?.ToString() != "1024x1024" || body?["quality"]?.ToString() != "low"
                || body?["prompt"]?.ToString().Length is not (> 0 and <= 200)
                || endpointPath?.TrimStart('/') is not ("images/generations" or "v1/images/generations")))
            throw new InvalidOperationException("候选验收最终请求超出已授权的图片范围，未发送请求。");
        return new GatewayRawRequest
        {
            CanonicalImageRequest = spec,
            RequiredOfferingId = source.RequiredOfferingId,
            RequiredLogicalModelPublicId = source.RequiredLogicalModelPublicId,
            AppCallerCode = source.AppCallerCode,
            ModelType = source.ModelType,
            ExpectedModel = source.ExpectedModel,
            PinnedPlatformId = source.PinnedPlatformId,
            PinnedModelId = source.PinnedModelId,
            EndpointPath = endpointPath,
            RequestBody = body ?? source.RequestBody,
            IsMultipart = isMultipart,
            MultipartFields = multipartFields,
            MultipartFiles = multipartFiles,
            MultipartFileRefs = multipartFiles is null ? source.MultipartFileRefs : null,
            HttpMethod = source.HttpMethod,
            ExtraHeaders = source.ExtraHeaders,
            TimeoutSeconds = source.TimeoutSeconds,
            ExpectBinaryResponse = source.ExpectBinaryResponse,
            Context = source.Context,
        };
    }

    private static GatewayRawRequest PrepareCanonicalImageRequestForResolution(
        GatewayRawRequest source,
        ModelResolutionResult? currentResolution,
        ModelResolutionResult targetResolution)
    {
        if (source.CanonicalImageRequest is null)
            return source;

        var hasPreparedWireRequest = source.IsMultipart || source.RequestBody is not null;
        return hasPreparedWireRequest && currentResolution is null
            ? source
            : RebuildCanonicalImageRequest(source, targetResolution);
    }

    private static GatewayRawRequest ApplyResolvedImageSizeControlToBuiltRequest(
        GatewayRawRequest source,
        ModelResolutionResult resolution)
    {
        var capability = ImageSizeControlCapabilities.Parse(resolution.ParameterCapabilities);
        if (!HasBuiltImageWireRequest(source)) return RebuildCanonicalImageRequest(source, resolution);
        if (!capability.IsConfigured) return source;

        var body = source.RequestBody?.DeepClone().AsObject();
        var multipartFields = source.MultipartFields is null
            ? null
            : new Dictionary<string, object>(source.MultipartFields, StringComparer.Ordinal);
        var effectiveSize = ResolveEffectiveImageSizeFromWire(
            body,
            multipartFields,
            source.CanonicalImageRequest!.Size,
            resolution.ActualModel);
        ApplyConfiguredImageSizeControl(
            body,
            multipartFields,
            capability,
            effectiveSize);

        var promptUpdated = ApplyConfiguredSizePromptToWire(
                body,
                multipartFields,
                source.CanonicalImageRequest.Prompt,
                effectiveSize,
                capability.UsePrompt);
        if (capability.UsePrompt && !promptUpdated)
        {
            return RebuildCanonicalImageRequest(source, resolution);
        }

        return CopyRawRequestWithWire(source, body, multipartFields);
    }

    private static bool HasBuiltImageWireRequest(GatewayRawRequest request)
        => request.IsMultipart
            ? request.MultipartFields is not null
              || request.MultipartFiles is not null
              || request.MultipartFileRefs is not null
            : request.RequestBody is { Count: > 0 };

    private static GatewayRawRequest CopyRawRequestWithWire(
        GatewayRawRequest source,
        JsonObject? body,
        Dictionary<string, object>? multipartFields,
        Dictionary<string, (string FileName, byte[] Content, string MimeType)>? multipartFiles = null,
        GatewayCanonicalImageRequest? canonicalImageRequest = null)
        => new()
        {
            CanonicalImageRequest = canonicalImageRequest ?? source.CanonicalImageRequest,
            RequiredLogicalModelPublicId = source.RequiredLogicalModelPublicId,
            RequiredOfferingId = source.RequiredOfferingId,
            AppCallerCode = source.AppCallerCode,
            ModelType = source.ModelType,
            EndpointPath = source.EndpointPath,
            ExpectedModel = source.ExpectedModel,
            PinnedPlatformId = source.PinnedPlatformId,
            PinnedModelId = source.PinnedModelId,
            RequestBody = body,
            IsMultipart = source.IsMultipart,
            MultipartFields = multipartFields,
            MultipartFiles = multipartFiles ?? source.MultipartFiles,
            MultipartFileRefs = source.MultipartFileRefs,
            HttpMethod = source.HttpMethod,
            ExtraHeaders = source.ExtraHeaders,
            TimeoutSeconds = source.TimeoutSeconds,
            ExpectBinaryResponse = source.ExpectBinaryResponse,
            Context = source.Context,
        };

    private static bool ApplyConfiguredSizePromptToWire(
        JsonObject? body,
        Dictionary<string, object>? multipartFields,
        string fallbackPrompt,
        string? requestedSize,
        bool usePrompt)
    {
        string Transform(string? prompt)
        {
            var originalPrompt = ImageGenRequestBuilder.RemoveSizePromptDirective(
                string.IsNullOrWhiteSpace(prompt) ? fallbackPrompt : prompt);
            return usePrompt
                ? ImageGenRequestBuilder.ApplyConfiguredSizePrompt(originalPrompt, requestedSize)
                : originalPrompt;
        }

        if (multipartFields is not null
            && multipartFields.TryGetValue("prompt", out var multipartPrompt))
        {
            multipartFields["prompt"] = Transform(multipartPrompt?.ToString());
            return true;
        }
        if (body is null) return false;
        if (body["prompt"] is JsonValue promptValue
            && promptValue.TryGetValue<string>(out var topLevelPrompt))
        {
            body["prompt"] = Transform(topLevelPrompt);
            return true;
        }
        if (body["messages"] is JsonArray messages)
        {
            foreach (var message in messages.OfType<JsonObject>())
            {
                if (message["role"] is JsonValue roleValue
                    && roleValue.TryGetValue<string>(out var role)
                    && !string.Equals(role, "user", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (message["content"] is JsonValue contentValue
                    && contentValue.TryGetValue<string>(out var contentPrompt))
                {
                    message["content"] = Transform(contentPrompt);
                    return true;
                }
                if (message["content"] is not JsonArray contentParts) continue;
                foreach (var part in contentParts.OfType<JsonObject>())
                {
                    if (part["text"] is not JsonValue textValue
                        || !textValue.TryGetValue<string>(out var textPrompt)) continue;
                    part["text"] = Transform(textPrompt);
                    return true;
                }
            }
        }
        if (body["contents"] is JsonArray contents)
        {
            foreach (var content in contents.OfType<JsonObject>())
            {
                if (content["parts"] is not JsonArray parts) continue;
                foreach (var part in parts.OfType<JsonObject>())
                {
                    if (part["text"] is not JsonValue textValue
                        || !textValue.TryGetValue<string>(out var textPrompt)) continue;
                    part["text"] = Transform(textPrompt);
                    return true;
                }
            }
        }
        return false;
    }

    private static string? ResolveEffectiveImageSizeFromWire(
        JsonObject? body,
        Dictionary<string, object>? multipartFields,
        string? fallbackSize,
        string? actualModel)
    {
        static string? NormalizeSizeValue(object? value)
        {
            var raw = value?.ToString();
            if (string.IsNullOrWhiteSpace(raw)) return null;
            var parts = raw.Split(
                new[] { 'x', 'X' },
                StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            return parts.Length == 2
                   && int.TryParse(parts[0], out var width)
                   && int.TryParse(parts[1], out var height)
                   && width > 0
                   && height > 0
                ? $"{width}x{height}"
                : null;
        }

        static int? ReadPositiveInt(object? value)
        {
            try
            {
                var number = Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
                return number > 0 ? number : null;
            }
            catch (Exception) when (value is not null)
            {
                return null;
            }
        }

        var bodySize = body?["size"] is JsonValue bodySizeValue
            && bodySizeValue.TryGetValue<string>(out var bodySizeText)
            ? NormalizeSizeValue(bodySizeText)
            : null;
        if (bodySize is not null) return bodySize;

        var bodyWidth = body?["width"] is JsonValue bodyWidthValue
            ? ReadPositiveInt(bodyWidthValue.ToString())
            : null;
        var bodyHeight = body?["height"] is JsonValue bodyHeightValue
            ? ReadPositiveInt(bodyHeightValue.ToString())
            : null;
        if (bodyWidth.HasValue && bodyHeight.HasValue)
            return $"{bodyWidth.Value}x{bodyHeight.Value}";

        if (multipartFields is not null)
        {
            if (multipartFields.TryGetValue("size", out var multipartSize))
            {
                var normalizedMultipartSize = NormalizeSizeValue(multipartSize);
                if (normalizedMultipartSize is not null) return normalizedMultipartSize;
            }
            var multipartWidth = multipartFields.TryGetValue("width", out var widthValue)
                ? ReadPositiveInt(widthValue)
                : null;
            var multipartHeight = multipartFields.TryGetValue("height", out var heightValue)
                ? ReadPositiveInt(heightValue)
                : null;
            if (multipartWidth.HasValue && multipartHeight.HasValue)
                return $"{multipartWidth.Value}x{multipartHeight.Value}";
        }

        var adapterSize = ImageGenModelAdapterRegistry.BuildRequestParams(actualModel, fallbackSize).Adaptation.Size;
        return NormalizeSizeValue(adapterSize)
               ?? NormalizeSizeValue(fallbackSize)
               ?? fallbackSize;
    }

    private static void ApplyConfiguredImageSizeControl(
        JsonObject? body,
        Dictionary<string, object>? multipartFields,
        ImageSizeControlCapabilityState capability,
        string? requestedSize)
    {
        var existingGoogleImageSize = body?["generationConfig"]?["imageConfig"]?["imageSize"]
            is JsonValue imageSizeValue
            && imageSizeValue.TryGetValue<string>(out var imageSizeText)
                ? imageSizeText
                : null;
        var existingResolution = body?["resolution"]?.DeepClone();
        var existingAspectRatio = body?["aspect_ratio"] is JsonValue aspectRatioValue
            && aspectRatioValue.TryGetValue<string>(out var aspectRatioText)
                ? aspectRatioText
                : null;
        var existingMultipartResolution = multipartFields is not null
            && multipartFields.TryGetValue("resolution", out var multipartResolution)
                ? multipartResolution
                : null;
        var existingMultipartAspectRatio = multipartFields is not null
            && multipartFields.TryGetValue("aspect_ratio", out var multipartAspectRatio)
                ? multipartAspectRatio?.ToString()
                : null;
        RemoveImageSizeFields(body, multipartFields);
        if (!capability.UseField || string.IsNullOrWhiteSpace(capability.FieldFormat)) return;

        var normalizedSize = string.IsNullOrWhiteSpace(requestedSize) ? "1024x1024" : requestedSize.Trim();
        var aspectRatio = ImageGenRequestBuilder.DeriveOpenRouterAspectRatio(normalizedSize) ?? "1:1";
        var (width, height) = ParseImageSize(normalizedSize);

        if (body is not null)
        {
            switch (capability.FieldFormat)
            {
                case ImageSizeFieldFormats.Size:
                    body["size"] = normalizedSize;
                    break;
                case ImageSizeFieldFormats.WidthHeight:
                    body["width"] = width;
                    body["height"] = height;
                    break;
                case ImageSizeFieldFormats.AspectRatio:
                    body["aspect_ratio"] = string.IsNullOrWhiteSpace(existingAspectRatio)
                        ? aspectRatio
                        : existingAspectRatio;
                    if (existingResolution is not null) body["resolution"] = existingResolution;
                    break;
                case ImageSizeFieldFormats.ImageConfigAspectRatio:
                    if (body["generationConfig"] is JsonObject generationConfig)
                    {
                        var googleImageConfig = generationConfig["imageConfig"] as JsonObject ?? new JsonObject();
                        googleImageConfig["aspectRatio"] = aspectRatio;
                        var (_, computedImageSize) = LLM.Adapters.GooglePlatformAdapter.ParseSizeToGoogleParams(normalizedSize);
                        googleImageConfig["imageSize"] = string.IsNullOrWhiteSpace(existingGoogleImageSize)
                            ? computedImageSize
                            : existingGoogleImageSize;
                        generationConfig["imageConfig"] = googleImageConfig;
                    }
                    else
                    {
                        var imageConfig = body["image_config"] as JsonObject ?? new JsonObject();
                        imageConfig["aspect_ratio"] = aspectRatio;
                        body["image_config"] = imageConfig;
                    }
                    break;
            }
        }

        if (multipartFields is not null)
        {
            switch (capability.FieldFormat)
            {
                case ImageSizeFieldFormats.Size:
                    multipartFields["size"] = normalizedSize;
                    break;
                case ImageSizeFieldFormats.WidthHeight:
                    multipartFields["width"] = width;
                    multipartFields["height"] = height;
                    break;
                case ImageSizeFieldFormats.AspectRatio:
                    multipartFields["aspect_ratio"] = string.IsNullOrWhiteSpace(existingMultipartAspectRatio)
                        ? aspectRatio
                        : existingMultipartAspectRatio;
                    if (existingMultipartResolution is not null)
                        multipartFields["resolution"] = existingMultipartResolution;
                    break;
                case ImageSizeFieldFormats.ImageConfigAspectRatio:
                    multipartFields["image_config.aspect_ratio"] = aspectRatio;
                    break;
            }
        }
    }

    private static void RemoveImageSizeFields(JsonObject? body, Dictionary<string, object>? multipartFields)
    {
        if (body is not null)
        {
            body.Remove("size");
            body.Remove("width");
            body.Remove("height");
            body.Remove("aspect_ratio");
            body.Remove("aspectRatio");
            body.Remove("resolution");
            if (body["image_config"] is JsonObject imageConfig)
            {
                imageConfig.Remove("aspect_ratio");
                if (imageConfig.Count == 0) body.Remove("image_config");
            }
            if (body["generationConfig"] is JsonObject generationConfig
                && generationConfig["imageConfig"] is JsonObject googleImageConfig)
            {
                googleImageConfig.Remove("aspectRatio");
                googleImageConfig.Remove("imageSize");
            }
        }

        if (multipartFields is null) return;
        multipartFields.Remove("size");
        multipartFields.Remove("width");
        multipartFields.Remove("height");
        multipartFields.Remove("aspect_ratio");
        multipartFields.Remove("aspectRatio");
        multipartFields.Remove("resolution");
        multipartFields.Remove("image_config.aspect_ratio");
    }

    private static (int Width, int Height) ParseImageSize(string normalizedSize)
    {
        var parts = normalizedSize.Split(new[] { 'x', 'X' }, StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        return parts.Length == 2
               && int.TryParse(parts[0], out var width)
               && int.TryParse(parts[1], out var height)
               && width > 0
               && height > 0
            ? (width, height)
            : (1024, 1024);
    }

    private static string EnsureImageDataUri(string value)
        => value.StartsWith("data:", StringComparison.OrdinalIgnoreCase) ? value : $"data:image/png;base64,{value}";

    private static bool IsSpeechRawRequest(GatewayRawRequest request)
        => string.Equals(request.ModelType, ModelTypes.Tts, StringComparison.OrdinalIgnoreCase);

    private bool RequiresBoundedRawRead(GatewayRawRequest request, ModelResolutionResult resolution)
        => IsSpeechRawRequest(request)
           || resolution.IsExchange && _transformerRegistry.Get(resolution.ExchangeTransformerType) is IRawExchangeResponseTransformer;

    private async Task<byte[]> ReadRawExchangeContentAsync(
        HttpContent content, GatewayRawRequest request, ModelResolutionResult resolution, CancellationToken ct)
    {
        var transformer = resolution.IsExchange
            ? _transformerRegistry.Get(resolution.ExchangeTransformerType) as IRawExchangeResponseTransformer : null;
        var limit = transformer?.MaxResponseBytes
                    ?? (IsSpeechRawRequest(request) ? GatewaySpeechResponseLimits.MaxAudioBytes : 0);
        if (limit == 0)
            return await content.ReadAsByteArrayAsync(ct);

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(Math.Max(1, request.TimeoutSeconds)));
        await using var input = await content.ReadAsStreamAsync(timeout.Token);
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        // 多读一个字节，仅用来证明上游响应超限；转换器会将其判失败并记录截断原因。
        while (buffer.Length <= limit)
        {
            var remaining = (int)Math.Min(chunk.Length, limit + 1L - buffer.Length);
            var count = await input.ReadAsync(chunk.AsMemory(0, remaining), timeout.Token);
            if (count == 0) break;
            buffer.Write(chunk, 0, count);
        }
        return buffer.ToArray();
    }

    private static GatewayRawRequest NormalizeImageInputs(GatewayRawRequest source)
    {
        var spec = source.CanonicalImageRequest;
        GatewayCanonicalImageRequest? canonical = null;
        if (spec is not null)
        {
            canonical = new GatewayCanonicalImageRequest
            {
                Prompt = spec.Prompt,
                Count = spec.Count,
                Size = spec.Size,
                ResponseFormat = spec.ResponseFormat,
                Quality = spec.Quality,
                // URL 引用由已有协议处理；此处不新增网络读取或改变 URL 安全边界。
                Images = spec.Images.Select(value =>
                    Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https"
                        ? value
                        : ImageInputNormalizer.Read(value).DataUri).ToList(),
                MaskBase64 = spec.MaskBase64 is null ? null : ImageInputNormalizer.Read(spec.MaskBase64, forMask: true).DataUri,
            };
        }
        Dictionary<string, (string FileName, byte[] Content, string MimeType)>? files = null;
        if (source.MultipartFiles is not null)
        {
            files = new(source.MultipartFiles, StringComparer.Ordinal);
            foreach (var (field, file) in source.MultipartFiles)
            {
                if (field != "mask" && field != "image" && field != "image[]"
                    && !IsIndexedMultipartArrayField(field, "image")) continue;
                var image = ImageInputNormalizer.Read(file.Content, forMask: field == "mask");
                if (field == "mask") image = ImageInputNormalizer.ToOpenAiMask(image);
                var stem = Path.GetFileNameWithoutExtension(file.FileName);
                files[field] = (image.FileName(string.IsNullOrWhiteSpace(stem) ? "input" : stem), image.Bytes, image.MimeType);
            }
        }
        return canonical is null && files is null
            ? source
            : CopyRawRequestWithWire(source, source.RequestBody, source.MultipartFields, files, canonical);
    }

    /// <summary>
    /// 发送阶段的核心实现：接收已解析的 <see cref="ModelResolutionResult"/>，
    /// 执行 HTTP 请求、日志写入、健康状态回写等所有"发送后"逻辑。
    /// 遵循 compute-then-send 原则（见 .claude/rules/compute-then-send.md）：
    /// 调用此方法时模型已确定，内部不再调用 _modelResolver.ResolveAsync。
    /// </summary>
    private async Task<GatewayRawResponse> ExecuteRawWithResolutionAsync(
        GatewayRawRequest request,
        ModelResolutionResult resolution,
        DateTime startedAt,
        CancellationToken ct,
        bool rebuildCanonicalImageRequest = false,
        CancellationToken callerCancellation = default,
        List<LlmProviderAttempt>? priorAttempts = null)
    {
        var billingAlerts = new List<GatewayBillingAlert>();
        // 同一上游沿用调用方通过 ImageGenRequestBuilder 算好的 wire 请求，再叠加显式 image_size 能力；
        // 这样 inherit 不会丢失旧适配器的字段重命名/response_format 约束，端点与尺寸重试也会重新
        // 应用显式能力。只有切换 Provider candidate 或调用方未提供 wire 请求时才完整重建。
        string? logId = null;
        GatewayProviderConcurrencyLease? providerLease = null;
        var gatewayTransport = request.Context?.GatewayTransport ?? GatewayTransports.Http;
        List<LlmProviderAttempt>? rawProviderAttempts = null;

        try
        {
            if (request.CanonicalImageRequest is not null)
            {
                if (!string.IsNullOrWhiteSpace(request.RequiredLogicalModelPublicId)
                    && (!HasBuiltImageWireRequest(request) || rebuildCanonicalImageRequest))
                {
                    var validation = ImageGen.GatewayImageModelCatalog.ValidateRequest(
                        request.CanonicalImageRequest, resolution.ToGatewayResolution(billingAlerts));
                    if (validation is not null)
                        return GatewayRawResponse.Fail("IMAGE_REQUEST_INVALID", validation, 400);
                }
                request = rebuildCanonicalImageRequest
                    ? RebuildCanonicalImageRequest(request, resolution)
                    : ApplyResolvedImageSizeControlToBuiltRequest(request, resolution);
            }

            // 上游调用方已经按首个 Offering 完成模型级参数适配时必须原样保留；仅 canonical
            // 请求没有 wire body 时才在此补建。跨 Offering 切换则只在协议变化时重建。
            request = PrepareCanonicalImageRequestForResolution(request, null, resolution);

            var gatewayResolution = resolution.ToGatewayResolution(billingAlerts);
            rawProviderAttempts = priorAttempts ?? BuildProviderAttempts(resolution, gatewayTransport);
            var concurrency = await AcquireProviderConcurrencyAsync(request.Context?.TenantId, resolution, request.TimeoutSeconds, ct);
            if (!concurrency.Allowed)
            {
                var admissionMessage = ProviderAdmissionMessage(concurrency.ErrorCode);
                CompleteRawAdmissionRejection(request, resolution, rawProviderAttempts, admissionMessage);
                var legalCandidates = GetProviderRetryResolutions(resolution, request);
                if (!ct.IsCancellationRequested && request.CanonicalImageRequest is not null
                    && legalCandidates.Count > 1)
                {
                    var candidate = legalCandidates[1];
                    candidate.RetryCandidates = legalCandidates.Skip(2).ToList();
                    AddPendingProviderAttempt(rawProviderAttempts, candidate, gatewayTransport,
                        $"previous candidate admission rejected: {concurrency.ErrorCode}");
                    return await ExecuteRawWithResolutionAsync(
                        request, candidate, startedAt, ct, rebuildCanonicalImageRequest: true,
                        callerCancellation: callerCancellation, priorAttempts: rawProviderAttempts);
                }
                _ = TryBuildRawHttpRequest(request, resolution, out var rejectedBuild);
                using var rejectedRequest = rejectedBuild?.HttpRequest;
                logId = await StartRawLogAsync(request, gatewayResolution,
                    rejectedBuild?.Endpoint ?? resolution.ApiUrl!, rejectedBuild?.RequestBodyForLog ?? "{}",
                    startedAt, CancellationToken.None, rawProviderAttempts[^1]);
                await FinishRawLogAsync(logId, 429, admissionMessage,
                    (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, resolution, request,
                    gatewayTransport, CancellationToken.None, rawProviderAttempts);
                return new GatewayRawResponse
                {
                    Success = false, ErrorCode = concurrency.ErrorCode, ErrorMessage = admissionMessage,
                    StatusCode = 429, LogId = logId, Resolution = gatewayResolution,
                };
            }
            providerLease = concurrency.Lease;

            if (resolution.IsExchange
                && string.Equals(resolution.ExchangeTransformerType, "doubao-asr-stream", StringComparison.OrdinalIgnoreCase))
            {
                return await ExecuteDoubaoStreamAsrWithResolutionAsync(
                    request,
                    resolution,
                    gatewayResolution,
                    startedAt,
                    ct);
            }

            // 2. 选择适配器并构建 endpoint
            var isExchange = resolution.IsExchange;
            var adapter = isExchange ? null : GetAdapterForResolution(resolution);
            string endpoint;

            if (isExchange)
            {
                // Exchange 模式：直接使用目标 URL，支持 {model} 占位符替换
                endpoint = ResolveEndpointTemplate(resolution.ApiUrl!, resolution.ActualModel);
            }
            else if (string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath ?? request.EndpointPath))
            {
                // 使用适配器构建默认 endpoint（处理不同平台的 URL 格式）
                endpoint = adapter?.BuildEndpoint(resolution.ApiUrl!, request.ModelType)
                    ?? $"{resolution.ApiUrl!.TrimEnd('/')}/v1/chat/completions";
            }
            else
            {
                endpoint = string.IsNullOrWhiteSpace(resolution.OfferingEndpointPath)
                    ? BuildEndpointFromPath(resolution.ApiUrl!, request.EndpointPath!)
                    : BuildOfferingEndpoint(resolution.ApiUrl!, resolution.OfferingEndpointPath);
            }

            // 3. 构建 HTTP 请求
            HttpRequestMessage httpRequest;
            string requestBodyForLog;

            if (isExchange)
            {
                // ========== Exchange 中继模式 ==========
                var transformer = _transformerRegistry.Get(resolution.ExchangeTransformerType);
                if (transformer == null)
                {
                    return GatewayRawResponse.Fail("EXCHANGE_TRANSFORMER_NOT_FOUND",
                        $"Exchange 转换器未找到: {resolution.ExchangeTransformerType}", 400);
                }

                var rawBody = request.RequestBody ?? new JsonObject();

                // Exchange 模式下处理 multipart 请求：将字段和文件合并到 JSON
                if (request.IsMultipart)
                {
                    rawBody = ConsolidateMultipartToJson(request);
                    _logger.LogInformation(
                        "[LlmGateway.Exchange] Multipart → JSON 合并完成，字段数: {FieldCount}, 文件数: {FileCount}",
                        request.MultipartFields?.Count ?? 0,
                        request.MultipartFiles?.Count ?? 0);
                }
                if (TryBuildRawCapabilityFailure(request, resolution, rawBody, out var capabilityError))
                {
                    return capabilityError!;
                }

                // 智能路由：根据请求内容决定实际目标 URL
                ApplyResolvedMaxTokensCap(rawBody, resolution);
                var resolvedUrl = transformer.ResolveTargetUrl(endpoint, rawBody, resolution.ExchangeTransformerConfig);
                if (resolvedUrl != null) endpoint = resolvedUrl;

                var transformedBody = transformer.TransformRequest(rawBody, resolution.ExchangeTransformerConfig);
                if (ReadVideoSubmitModel(request, transformer, transformedBody) is { } videoModel)
                    rawProviderAttempts[^1].Model = videoModel;

                _logger.LogInformation(
                    "[LlmGateway.Exchange] 请求转换完成\n" +
                    "  Exchange: {ExchangeName}\n" +
                    "  Transformer: {Transformer}\n" +
                    "  TargetUrl: {TargetUrl}",
                    resolution.ExchangeName, resolution.ExchangeTransformerType, endpoint);

                var jsonContent = transformedBody.ToJsonString();
                httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint);
                if (!HttpMethodAllowsEmptyBody(request.HttpMethod))
                {
                    httpRequest.Content = new StringContent(jsonContent, System.Text.Encoding.UTF8, "application/json");
                }
                requestBodyForLog = jsonContent;

                // Exchange 转换器额外 headers（如 X-Api-Resource-Id）
                var extraTransformerHeaders = transformer.GetExtraHeaders(resolution.ExchangeTransformerConfig);
                if (extraTransformerHeaders != null)
                {
                    foreach (var (key, value) in extraTransformerHeaders)
                    {
                        httpRequest.Headers.TryAddWithoutValidation(key, value);
                    }
                }
            }
            else if (request.IsMultipart)
            {
                if (TryBuildRawCapabilityFailure(request, resolution, null, out var capabilityError))
                {
                    return capabilityError!;
                }

                // multipart/form-data 请求
                var multipartContent = new MultipartFormDataContent();

                // 添加 model 字段
                multipartContent.Add(new StringContent(resolution.ActualModel ?? string.Empty), "model");

                // 添加其他字段
                if (request.MultipartFields != null)
                {
                    foreach (var (key, value) in request.MultipartFields)
                    {
                        if (key != "model") // model 已经添加
                        {
                            multipartContent.Add(new StringContent(value?.ToString() ?? ""), key);
                        }
                    }
                }

                // 添加文件
                if (request.MultipartFiles != null)
                {
                    foreach (var (fieldName, fileInfo) in request.MultipartFiles)
                    {
                        var fileContent = new ByteArrayContent(fileInfo.Content);
                        fileContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue(fileInfo.MimeType);
                        multipartContent.Add(fileContent, NormalizeMultipartSendFieldName(fieldName), fileInfo.FileName);
                    }
                }

                httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint)
                {
                    Content = multipartContent
                };
                requestBodyForLog = BuildMultipartRequestBodyForLog(request, endpoint);
            }
            else
            {
                // JSON 请求
                var requestBody = request.RequestBody?.DeepClone() as JsonObject ?? new JsonObject();
                var suppliedParameterNames = CaptureSuppliedParameterNames(request.Context, requestBody);
                requestBody["model"] = resolution.ActualModel;
                if (IsChatCompletionsEndpoint(endpoint))
                    ApplyOpenAiChatCompletionsCompatibility(requestBody, resolution, request.Context);
                ApplyResolvedMaxTokensCap(requestBody, resolution);
                if (TryBuildRawCapabilityFailure(request, resolution, requestBody, out var capabilityError, suppliedParameterNames))
                {
                    return capabilityError!;
                }

                var jsonContent = requestBody.ToJsonString();
                httpRequest = new HttpRequestMessage(new HttpMethod(request.HttpMethod), endpoint)
                {
                    Content = new StringContent(jsonContent, System.Text.Encoding.UTF8, "application/json")
                };
                requestBodyForLog = jsonContent;
            }

            if (request.Context?.SourceTask?.StartsWith("ModelUpgradeCanaryWorker:", StringComparison.Ordinal) == true
                && request.ModelType == ModelTypes.Chat
                && !IsBoundedCanaryChatWire(request, resolution.OfferingId, resolution.Protocol ?? resolution.PlatformType, requestBodyForLog, resolution.ActualModel))
                return GatewayRawResponse.Fail("GATEWAY_CANARY_WIRE_DENIED", "候选验收最终聊天参数超出许可范围，未发送请求。", 409);

            // 4. 设置请求头（支持 Exchange 可配置认证方案）
            if (!string.IsNullOrWhiteSpace(resolution.ApiKey))
            {
                var authScheme = isExchange
                    ? resolution.ExchangeAuthScheme
                    : GetDefaultAuthSchemeForResolution(resolution);
                SetAuthHeader(httpRequest, authScheme ?? "Bearer", resolution.ApiKey);
            }
            ApplyRequiredProviderHeaders(httpRequest, resolution);

            if (request.ExtraHeaders != null)
            {
                foreach (var (key, value) in request.ExtraHeaders)
                {
                    httpRequest.Headers.TryAddWithoutValidation(key, value);
                }
            }

            ApplyOpenRouterAttribution(httpRequest, resolution.ApiUrl, request.AppCallerCode);

            // 5. 写入日志（开始）
            RecordRawIdentity(request, resolution, httpRequest, rawProviderAttempts);
            logId = await StartRawLogAsync(request, gatewayResolution, endpoint, requestBodyForLog, startedAt, ct, rawProviderAttempts[^1]);

            // 6. 发送请求
            using var outboundClients = new UpstreamProxyClientScope(_httpClientFactory, IsExternalTenant(request.Context?.TenantId));
            var httpClient = outboundClients.Get(resolution, request.TimeoutSeconds);
            var retryResolutions = GetProviderRetryResolutions(resolution, request);

            _logger.LogInformation(
                "[LlmGateway.SendRaw] 向 LLM 发起原始请求\n" +
                "  AppCallerCode: {AppCallerCode}\n" +
                "  ActualModel: {ActualModel}\n" +
                "  Platform: {Platform}\n" +
                "  Endpoint: {Endpoint}\n" +
                "  IsMultipart: {IsMultipart}",
                request.AppCallerCode,
                rawProviderAttempts[^1].Model,
                resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                endpoint,
                request.IsMultipart);

            var submitStartedAt = DateTime.UtcNow;
            Exception? lastTransportFailure = null;
            HttpResponseMessage response;
            try
            {
                if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                MarkLastSendAttemptReachedProvider(rawProviderAttempts, resolution.OfferingId);
                response = await httpClient.SendAsync(httpRequest,
                    RequiresBoundedRawRead(request, resolution)
                        ? HttpCompletionOption.ResponseHeadersRead : HttpCompletionOption.ResponseContentRead, ct);
            }
            catch (Exception sendException) when (sendException is not TaskExecutionAdmissionException)
            {
                var (sendMessage, sendStatusCode) = ClassifyTransportException(
                    sendException,
                    callerCancellation.IsCancellationRequested);
                _logger.LogWarning(sendException,
                    "[LlmGateway.SendRaw] HttpClient.SendAsync 失败 status={Code} model={Model}",
                    sendStatusCode,
                    rawProviderAttempts[^1].Model);
                lastTransportFailure = sendException;
                RecordTransportFailure(rawProviderAttempts, sendException, sendStatusCode,
                    (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds, sendMessage);
                response = new HttpResponseMessage((System.Net.HttpStatusCode)sendStatusCode)
                {
                    Content = new StringContent(sendMessage, Encoding.UTF8, "text/plain")
                };
            }

            // 检测响应类型：二进制（音频 / 视频 / 图片等）还是文本（JSON）。
            // 先无损读出全部字节，再决定按二进制还是文本处理——避免下游把二进制 Content-Type 标错
            // （OpenRouter 视频下载实际回 mp4 却标 application/json）时用 ReadAsString 损坏字节。
            var contentType = response.Content.Headers.ContentType?.MediaType ?? "";
            var rawBytes = await ReadRawExchangeContentAsync(response.Content, request, resolution,
                lastTransportFailure is null ? ct : CancellationToken.None);
            var submitDurationMs = (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds;
            var isBinaryResponse = request.ExpectBinaryResponse ||
                                   contentType.StartsWith("audio/") ||
                                   contentType.StartsWith("video/") ||
                                   contentType.StartsWith("image/") ||
                                   contentType == "application/octet-stream" ||
                                   LooksBinary(rawBytes, contentType);

            string? responseBody;
            byte[]? binaryContent = null;

            if (isBinaryResponse && response.IsSuccessStatusCode)
            {
                binaryContent = rawBytes;
                responseBody = $"[binary:{contentType}, {rawBytes.Length} bytes]";
            }
            else
            {
                responseBody = System.Text.Encoding.UTF8.GetString(rawBytes);
            }
            CaptureBillingAlert(billingAlerts, resolution, (int)response.StatusCode, responseBody);
            CompleteLastSendAttempt(
                rawProviderAttempts,
                (int)response.StatusCode,
                submitDurationMs,
                response.IsSuccessStatusCode ? null : TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}");
            CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(a => a.Stage == "send"), responseBody,
                response.Headers.ToDictionary(h => h.Key, h => string.Join(", ", h.Value), StringComparer.OrdinalIgnoreCase),
                request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);

            async Task RunRawPocketFailoverAndCommitAsync()
            {
                while (!response.IsSuccessStatusCode
                       && lastTransportFailure is null
                       && !ct.IsCancellationRequested
                       && await TryFailoverPocketOnBillingFailureAsync(
                           resolution, (int)response.StatusCode, responseBody, request.Context?.TenantId, logId, ct))
                {
                    var pocketBuildError = TryBuildRawHttpRequest(request, resolution, out var pocketRetryBuild);
                    if (pocketBuildError != null || pocketRetryBuild == null)
                        break;

                    AddPendingProviderAttempt(rawProviderAttempts, resolution, gatewayTransport,
                        $"pocket quota exhausted with HTTP {(int)response.StatusCode}, switched to pocket #{resolution.PocketSlot}");
                    if (pocketRetryBuild.VideoModelForLog is { } pocketVideoModel)
                        rawProviderAttempts[^1].Model = pocketVideoModel;
                    RecordRawIdentity(request, resolution, pocketRetryBuild.HttpRequest, rawProviderAttempts);
                    response.Dispose();
                    gatewayResolution = resolution.ToGatewayResolution(billingAlerts);
                    submitStartedAt = DateTime.UtcNow;
                    try
                    {
                        if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                        MarkLastSendAttemptReachedProvider(rawProviderAttempts, resolution.OfferingId);
                        response = await httpClient.SendAsync(pocketRetryBuild.HttpRequest,
                            RequiresBoundedRawRead(request, resolution)
                                ? HttpCompletionOption.ResponseHeadersRead : HttpCompletionOption.ResponseContentRead, ct);
                    }
                    catch (Exception sendException) when (sendException is not TaskExecutionAdmissionException)
                    {
                        var (sendMessage, sendStatusCode) = ClassifyTransportException(sendException, callerCancellation.IsCancellationRequested);
                        lastTransportFailure = sendException;
                        RecordTransportFailure(rawProviderAttempts, sendException, sendStatusCode,
                            (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds, sendMessage);
                        response = new HttpResponseMessage((System.Net.HttpStatusCode)sendStatusCode)
                        {
                            Content = new StringContent(sendMessage, Encoding.UTF8, "text/plain")
                        };
                    }
                    contentType = response.Content.Headers.ContentType?.MediaType ?? "";
                    rawBytes = await ReadRawExchangeContentAsync(response.Content, request, resolution,
                        lastTransportFailure is null ? ct : CancellationToken.None);
                    submitDurationMs = (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds;
                    isBinaryResponse = request.ExpectBinaryResponse ||
                                       contentType.StartsWith("audio/") ||
                                       contentType.StartsWith("video/") ||
                                       contentType.StartsWith("image/") ||
                                       contentType == "application/octet-stream" ||
                                       LooksBinary(rawBytes, contentType);
                    if (isBinaryResponse && response.IsSuccessStatusCode)
                    {
                        binaryContent = rawBytes;
                        responseBody = $"[binary:{contentType}, {rawBytes.Length} bytes]";
                    }
                    else
                    {
                        binaryContent = null;
                        responseBody = System.Text.Encoding.UTF8.GetString(rawBytes);
                    }
                    CaptureBillingAlert(billingAlerts, resolution, (int)response.StatusCode, responseBody);
                    CompleteLastSendAttempt(
                        rawProviderAttempts,
                        (int)response.StatusCode,
                        submitDurationMs,
                        response.IsSuccessStatusCode ? null : TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}");
                    CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(a => a.Stage == "send"), responseBody,
                        response.Headers.ToDictionary(h => h.Key, h => string.Join(", ", h.Value), StringComparer.OrdinalIgnoreCase),
                        request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);
                }
            }

            await RunRawPocketFailoverAndCommitAsync();

            if (lastTransportFailure is not null)
                RecordTransportFailure(rawProviderAttempts, lastTransportFailure, (int)response.StatusCode,
                    submitDurationMs, responseBody!);
            ExcludeRateLimitedProvider(retryResolutions, 0, (int)response.StatusCode);

            var lastCandidateIndex = 0;
            for (var attemptIndex = 1;
                 !response.IsSuccessStatusCode
                 && !ct.IsCancellationRequested
                 && attemptIndex < retryResolutions.Count
                 && (lastTransportFailure is not null ? IsConfirmedNotSent(lastTransportFailure)
                     : ShouldRetryRawProviderResponse((int)response.StatusCode, responseBody, request));
                 attemptIndex++)
            {
                lastCandidateIndex = attemptIndex;
                if (HasTrackedHealthRoute(resolution))
                {
                    await RecordRawProviderFailureAsync(
                        resolution,
                        (int)response.StatusCode,
                        responseBody,
                        request,
                        ct);
                }

                var nextResolution = retryResolutions[attemptIndex];
                NotifyUpstreamFailoverViaBark(
                    request.Context?.TenantId,
                    resolution,
                    nextResolution,
                    (int)response.StatusCode,
                    logId);
                _logger.LogWarning(
                    "[LlmGateway.SendRaw] 原始请求失败，切换下一个 Provider candidate: status={StatusCode}, model={Model}, nextModel={NextModel}",
                    (int)response.StatusCode,
                    resolution.ActualModel,
                    nextResolution.ActualModel);

                AddPendingProviderAttempt(rawProviderAttempts, nextResolution, gatewayTransport,
                    $"previous candidate failed with HTTP {(int)response.StatusCode}");
                response.Dispose();

                request = PrepareCanonicalImageRequestForResolution(request, resolution, nextResolution);
                var buildError = TryBuildRawHttpRequest(request, nextResolution, out var nextBuild);
                resolution = nextResolution;
                gatewayResolution = resolution.ToGatewayResolution(billingAlerts);

                if (buildError != null || nextBuild == null)
                {
                    var buildStatusCode = buildError?.StatusCode > 0 ? buildError.StatusCode : 400;
                    var buildMessage = buildError?.ErrorMessage ?? buildError?.Content ?? "raw retry candidate build failed";
                    CompleteLastSendAttempt(rawProviderAttempts, buildStatusCode, 0, buildMessage);

                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        continue;
                    }

                    var dur = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                    await FinishRawLogAsync(logId, buildStatusCode, buildMessage, dur, resolution, request, gatewayTransport, ct, rawProviderAttempts);
                    if (!ct.IsCancellationRequested)
                    {
                        NotifyPoolAllUnavailableViaBarkIfApplicable(
                            request.Context?.TenantId,
                            resolution,
                            request.AppCallerCode,
                            buildStatusCode,
                            buildMessage,
                            logId,
                            allCandidatesExhausted: true);
                    }
                    return new GatewayRawResponse
                    {
                        Success = false,
                        StatusCode = buildStatusCode,
                        Content = buildMessage,
                        ErrorCode = buildError?.ErrorCode ?? "RAW_RETRY_BUILD_FAILED",
                        ErrorMessage = buildMessage,
                        Resolution = gatewayResolution,
                        DurationMs = dur,
                        LogId = logId
                    };
                }

                if (nextBuild.VideoModelForLog is { } retryVideoModel)
                    rawProviderAttempts[^1].Model = retryVideoModel;
                RecordRawIdentity(request, resolution, nextBuild.HttpRequest, rawProviderAttempts);
                if (providerLease is not null)
                {
                    await providerLease.DisposeAsync();
                    providerLease = null;
                }
                var retryConcurrency = await AcquireProviderConcurrencyAsync(request.Context?.TenantId, resolution, request.TimeoutSeconds, ct);
                if (!retryConcurrency.Allowed)
                {
                    var dur = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                    var message = ProviderAdmissionMessage(retryConcurrency.ErrorCode);
                    CompleteRawAdmissionRejection(request, resolution, rawProviderAttempts, message);
                    if (attemptIndex < retryResolutions.Count - 1)
                    {
                        continue;
                    }
                    await FinishRawLogAsync(logId, 429, message, dur, resolution, request, gatewayTransport, ct, rawProviderAttempts);
                    if (!ct.IsCancellationRequested)
                    {
                        NotifyPoolAllUnavailableViaBarkIfApplicable(
                            request.Context?.TenantId,
                            resolution,
                            request.AppCallerCode,
                            429,
                            message,
                            logId,
                            allCandidatesExhausted: true);
                    }
                    return GatewayRawResponse.Fail(retryConcurrency.ErrorCode, message, 429);
                }
                providerLease = retryConcurrency.Lease;

                endpoint = nextBuild.Endpoint;
                isExchange = nextBuild.IsExchange;

                _logger.LogInformation(
                    "[LlmGateway.SendRaw] 向 LLM 发起原始请求 retry\n" +
                    "  AppCallerCode: {AppCallerCode}\n" +
                    "  ActualModel: {ActualModel}\n" +
                    "  Platform: {Platform}\n" +
                    "  Endpoint: {Endpoint}\n" +
                    "  IsMultipart: {IsMultipart}\n" +
                    "  Attempt: {Attempt}/{AttemptCount}",
                    request.AppCallerCode,
                    rawProviderAttempts[^1].Model,
                    resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                    endpoint,
                    request.IsMultipart,
                    attemptIndex + 1,
                    retryResolutions.Count);

                submitStartedAt = DateTime.UtcNow;
                lastTransportFailure = null;
                try
                {
                    if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                    httpClient = outboundClients.Get(resolution, request.TimeoutSeconds);
                    MarkLastSendAttemptReachedProvider(rawProviderAttempts, resolution.OfferingId);
                    response = await httpClient.SendAsync(nextBuild.HttpRequest,
                        RequiresBoundedRawRead(request, resolution)
                            ? HttpCompletionOption.ResponseHeadersRead : HttpCompletionOption.ResponseContentRead, ct);
                }
                catch (Exception sendException) when (sendException is not TaskExecutionAdmissionException)
                {
                    var (sendMessage, sendStatusCode) = ClassifyTransportException(
                        sendException,
                        callerCancellation.IsCancellationRequested);
                    _logger.LogWarning(sendException,
                        "[LlmGateway.SendRaw] retry HttpClient.SendAsync 失败 status={Code} model={Model}",
                        sendStatusCode,
                        rawProviderAttempts[^1].Model);
                    lastTransportFailure = sendException;
                    RecordTransportFailure(rawProviderAttempts, sendException, sendStatusCode,
                        (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds, sendMessage);
                    response = new HttpResponseMessage((System.Net.HttpStatusCode)sendStatusCode)
                    {
                        Content = new StringContent(sendMessage, Encoding.UTF8, "text/plain")
                    };
                }
                contentType = response.Content.Headers.ContentType?.MediaType ?? "";
                rawBytes = await ReadRawExchangeContentAsync(response.Content, request, resolution,
                    lastTransportFailure is null ? ct : CancellationToken.None);
                submitDurationMs = (long)(DateTime.UtcNow - submitStartedAt).TotalMilliseconds;
                isBinaryResponse = request.ExpectBinaryResponse ||
                                   contentType.StartsWith("audio/") ||
                                   contentType.StartsWith("video/") ||
                                   contentType.StartsWith("image/") ||
                                   contentType == "application/octet-stream" ||
                                   LooksBinary(rawBytes, contentType);

                if (isBinaryResponse && response.IsSuccessStatusCode)
                {
                    binaryContent = rawBytes;
                    responseBody = $"[binary:{contentType}, {rawBytes.Length} bytes]";
                }
                else
                {
                    binaryContent = null;
                    responseBody = System.Text.Encoding.UTF8.GetString(rawBytes);
                }

                CaptureBillingAlert(billingAlerts, resolution, (int)response.StatusCode, responseBody);
                CompleteLastSendAttempt(
                    rawProviderAttempts,
                    (int)response.StatusCode,
                    submitDurationMs,
                    response.IsSuccessStatusCode ? null : TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}");
                if (lastTransportFailure is not null)
                    RecordTransportFailure(rawProviderAttempts, lastTransportFailure, (int)response.StatusCode,
                        submitDurationMs, responseBody!);
                CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(a => a.Stage == "send"), responseBody,
                    response.Headers.ToDictionary(h => h.Key, h => string.Join(", ", h.Value), StringComparer.OrdinalIgnoreCase),
                    request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);

                await RunRawPocketFailoverAndCommitAsync();
                ExcludeRateLimitedProvider(retryResolutions, attemptIndex, (int)response.StatusCode);
            }

            // 6.5 Exchange 异步轮询（submit+query 模式）
            var submitResponseHeaders = new Dictionary<string, string>();
            foreach (var h in response.Headers)
                submitResponseHeaders[h.Key] = string.Join(", ", h.Value);

            // 二进制响应（视频/图片下载）是终态读取，绝不是 async-submit 任务，
            // 必须跳过 Exchange 轮询，否则下载到的 mp4 字节会被当成"任务未完成"误进轮询。
            if (isExchange && !isBinaryResponse && _transformerRegistry.Get(resolution.ExchangeTransformerType) is IAsyncExchangeTransformer asyncTransformer)
            {
                // 检查 submit 响应状态
                if (asyncTransformer.IsTaskFailed((int)response.StatusCode, submitResponseHeaders, responseBody, out var submitError))
                {
                    var endedNow = DateTime.UtcNow;
                    var dur = (long)(endedNow - startedAt).TotalMilliseconds;
                    CompleteLastSendAttempt(rawProviderAttempts, (int)response.StatusCode, submitDurationMs, submitError);
                    await FinishRawLogAsync(
                        logId, (int)response.StatusCode, responseBody, dur, resolution, request, gatewayTransport, ct,
                        rawProviderAttempts, LlmCostEvidence.BuildSafeResponseHeaders(response, "application/json"));
                    var billing = GatewayBillingFailure.Classify((int)response.StatusCode, responseBody)
                        ?? GatewayBillingFailure.Classify(null, submitError);
                    CaptureBillingAlert(billingAlerts, resolution, (int)response.StatusCode, responseBody);
                    if (billing != null)
                        await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, billing.Code, billing.UserMessage,
                            resolution.ActualPlatformName ?? resolution.ActualPlatformId, resolution.ActualModel, _logger);
                    if (!ct.IsCancellationRequested)
                    {
                        NotifyPoolAllUnavailableViaBarkIfApplicable(
                            request.Context?.TenantId,
                            resolution,
                            request.AppCallerCode,
                            response.IsSuccessStatusCode ? 502 : (int)response.StatusCode,
                            submitError ?? responseBody,
                            logId,
                            allCandidatesExhausted: lastCandidateIndex >= retryResolutions.Count - 1);
                    }
                    return new GatewayRawResponse
                    {
                        Success = false, StatusCode = (int)response.StatusCode,
                        ErrorCode = billing?.Code ?? "EXCHANGE_ASYNC_SUBMIT_FAILED", ErrorMessage = billing?.UserMessage ?? submitError,
                        Resolution = gatewayResolution, LogId = logId, Content = responseBody, DurationMs = dur,
                    };
                }

                // IAsyncExchangeTransformer 的 submit 成功只代表任务已受理，不代表业务结果已生成。
                // 豆包 submit 与 query 完成都使用 20000000；若在 submit 上调用
                // IsTaskComplete，会把没有 result 的提交响应误当成最终响应并返回空转录。
                // 因此 submit 未失败后必须至少 query 一次，完成判断只用于 query 响应。
                if (response.IsSuccessStatusCode)
                {
                    _logger.LogInformation("[LlmGateway.Exchange.Async] 进入轮询模式, Exchange={ExchangeName}", resolution.ExchangeName);

                    var (queryUrl, queryBody, queryExtraHeaders) = asyncTransformer.BuildQueryRequest(
                        endpoint, (int)response.StatusCode, submitResponseHeaders, responseBody, resolution.ExchangeTransformerConfig);

                    var pollAttempt = 0;
                    var taskCompleted = false;
                    while (pollAttempt < asyncTransformer.MaxPollAttempts)
                    {
                        await Task.Delay(asyncTransformer.PollIntervalMs, ct);
                        pollAttempt++;

                        var queryRequest = new HttpRequestMessage(HttpMethod.Post, queryUrl)
                        {
                            Content = new StringContent(
                                queryBody?.ToJsonString() ?? "{}",
                                System.Text.Encoding.UTF8, "application/json")
                        };

                        // 设置认证头（与 submit 相同）
                        if (!string.IsNullOrWhiteSpace(resolution.ApiKey))
                        {
                            var authScheme = resolution.ExchangeAuthScheme ?? "Bearer";
                            SetAuthHeader(queryRequest, authScheme, resolution.ApiKey);
                        }

                        // 添加 query 额外 headers（包含 X-Tt-Logid 等）
                        foreach (var (key, value) in queryExtraHeaders)
                            queryRequest.Headers.TryAddWithoutValidation(key, value);

                        // 传递 submit 时的 X-Api-Request-Id（豆包 query 需要）
                        string? submitRequestId = null;
                        if (submitResponseHeaders.TryGetValue("X-Api-Request-Id", out var reqId))
                            submitRequestId = reqId;
                        else if (httpRequest.Headers.TryGetValues("X-Api-Request-Id", out var reqIdValues))
                            submitRequestId = reqIdValues.FirstOrDefault();
                        if (submitRequestId != null)
                            queryRequest.Headers.TryAddWithoutValidation("X-Api-Request-Id", submitRequestId);

                        using var queryClients = new UpstreamProxyClientScope(_httpClientFactory, IsExternalTenant(request.Context?.TenantId));
                        var queryClient = queryClients.Get(resolution, 30);
                        var queryStartedAt = DateTime.UtcNow;
                        HttpResponseMessage queryResp;
                        if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
                        try
                        {
                            queryResp = await queryClient.SendAsync(queryRequest, ct);
                        }
                        catch (Exception ex)
                        {
                            var failedPollDurationMs = (long)(DateTime.UtcNow - queryStartedAt).TotalMilliseconds;
                            var (queryMessage, queryStatusCode) = ClassifyTransportException(ex, callerCancellation.IsCancellationRequested);
                            AddProviderAttempt(
                                rawProviderAttempts,
                                resolution,
                                stage: "poll",
                                transport: gatewayTransport,
                                statusCode: queryStatusCode,
                                durationMs: failedPollDurationMs,
                                error: queryMessage,
                                reason: $"exchange async poll attempt {pollAttempt} transport failed");
                            throw;
                        }

                        var queryHeaders = new Dictionary<string, string>();
                        foreach (var h in queryResp.Headers)
                            queryHeaders[h.Key] = string.Join(", ", h.Value);

                        responseBody = await queryResp.Content.ReadAsStringAsync(ct);
                        var queryDurationMs = (long)(DateTime.UtcNow - queryStartedAt).TotalMilliseconds;
                        response = queryResp;

                        if (asyncTransformer.IsTaskComplete((int)queryResp.StatusCode, queryHeaders, responseBody))
                        {
                            taskCompleted = true;
                            AddProviderAttempt(
                                rawProviderAttempts,
                                resolution,
                                stage: "poll",
                                transport: gatewayTransport,
                                statusCode: (int)queryResp.StatusCode,
                                durationMs: queryDurationMs,
                                error: null,
                                reason: $"exchange async poll attempt {pollAttempt} complete");
                            CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(), responseBody, queryHeaders,
                                request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);
                            _logger.LogInformation(
                                "[LlmGateway.Exchange.Async] 任务完成, Exchange={ExchangeName}, pollAttempts={Attempts}",
                                resolution.ExchangeName, pollAttempt);
                            // 更新 submitResponseHeaders 为最终的 headers
                            submitResponseHeaders = queryHeaders;
                            break;
                        }

                        if (asyncTransformer.IsTaskFailed((int)queryResp.StatusCode, queryHeaders, responseBody, out var queryError))
                        {
                            AddProviderAttempt(
                                rawProviderAttempts,
                                resolution,
                                stage: "poll",
                                transport: gatewayTransport,
                                statusCode: (int)queryResp.StatusCode,
                                durationMs: queryDurationMs,
                                error: queryError,
                                reason: $"exchange async poll attempt {pollAttempt} failed");
                            CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(), responseBody, queryHeaders,
                                request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);
                            var endedNow = DateTime.UtcNow;
                            var dur = (long)(endedNow - startedAt).TotalMilliseconds;
                            await FinishRawLogAsync(
                                logId, (int)queryResp.StatusCode, responseBody, dur, resolution, request, gatewayTransport, ct,
                                rawProviderAttempts, LlmCostEvidence.BuildSafeResponseHeaders(queryResp, "application/json"));
                            var billing = GatewayBillingFailure.Classify((int)queryResp.StatusCode, responseBody)
                                ?? GatewayBillingFailure.Classify(null, queryError);
                            CaptureBillingAlert(billingAlerts, resolution, (int)queryResp.StatusCode, responseBody);
                            if (billing != null)
                                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, billing.Code, billing.UserMessage,
                                    resolution.ActualPlatformName ?? resolution.ActualPlatformId, resolution.ActualModel, _logger);
                            if (!ct.IsCancellationRequested)
                            {
                                NotifyPoolAllUnavailableViaBarkIfApplicable(
                                    request.Context?.TenantId,
                                    resolution,
                                    request.AppCallerCode,
                                    queryResp.IsSuccessStatusCode ? 502 : (int)queryResp.StatusCode,
                                    queryError ?? responseBody,
                                    logId,
                                    allCandidatesExhausted: lastCandidateIndex >= retryResolutions.Count - 1);
                            }
                            return new GatewayRawResponse
                            {
                                Success = false, StatusCode = (int)queryResp.StatusCode,
                                ErrorCode = billing?.Code ?? "EXCHANGE_ASYNC_QUERY_FAILED", ErrorMessage = billing?.UserMessage ?? queryError,
                                Resolution = gatewayResolution, LogId = logId, Content = responseBody, DurationMs = dur,
                            };
                        }

                        AddProviderAttempt(
                            rawProviderAttempts,
                            resolution,
                            stage: "poll",
                            transport: gatewayTransport,
                            statusCode: (int)queryResp.StatusCode,
                            durationMs: queryDurationMs,
                            error: null,
                            reason: $"exchange async poll attempt {pollAttempt} pending",
                            statusOverride: "pending");
                        CaptureRawAttemptEvidence(rawProviderAttempts.LastOrDefault(), responseBody, queryHeaders,
                            request.Context?.ProviderTaskId, request.ModelType == ModelTypes.VideoGen);

                        if (pollAttempt % 10 == 0)
                        {
                            _logger.LogInformation(
                                "[LlmGateway.Exchange.Async] 轮询中... Exchange={ExchangeName}, attempt={Attempt}",
                                resolution.ExchangeName, pollAttempt);
                        }
                    }

                    if (!taskCompleted)
                    {
                        var endedNow = DateTime.UtcNow;
                        var dur = (long)(endedNow - startedAt).TotalMilliseconds;
                        AddProviderAttempt(
                            rawProviderAttempts,
                            resolution,
                            stage: "poll-timeout",
                            transport: gatewayTransport,
                            statusCode: 408,
                            durationMs: dur,
                            error: "轮询超时",
                            reason: $"exchange async poll timeout after {pollAttempt} attempts");
                        await FinishRawLogAsync(logId, 408, "轮询超时", dur, resolution, request, gatewayTransport, ct, rawProviderAttempts);
                        if (!ct.IsCancellationRequested)
                        {
                            NotifyPoolAllUnavailableViaBarkIfApplicable(
                                request.Context?.TenantId,
                                resolution,
                                request.AppCallerCode,
                                408,
                                "轮询超时",
                                logId,
                                allCandidatesExhausted: lastCandidateIndex >= retryResolutions.Count - 1);
                        }
                        return GatewayRawResponse.Fail("EXCHANGE_ASYNC_TIMEOUT",
                            $"异步任务超时，已轮询 {pollAttempt} 次 ({pollAttempt * asyncTransformer.PollIntervalMs / 1000}秒)", 408);
                    }
                }
            }

            var endedAt = DateTime.UtcNow;
            var durationMs = (long)(endedAt - startedAt).TotalMilliseconds;

            async Task<GatewayRawResponse> FailMediaAsync(string code, string message, string audit)
            {
                CompleteLastSendAttempt(rawProviderAttempts, (int)response.StatusCode, submitDurationMs, code, forceFailure: true);
                if (HasTrackedHealthRoute(resolution))
                    await RecordRawProviderFailureAsync(resolution, (int)response.StatusCode, audit, request, ct);
                await FinishRawLogAsync(logId, (int)response.StatusCode, audit, durationMs,
                    resolution, request, gatewayTransport, ct, rawProviderAttempts,
                    LlmCostEvidence.BuildSafeResponseHeaders(response, contentType), failureCode: code);
                if (!ct.IsCancellationRequested)
                {
                    NotifyPoolAllUnavailableViaBarkIfApplicable(
                        request.Context?.TenantId,
                        resolution,
                        request.AppCallerCode,
                        response.IsSuccessStatusCode ? 502 : (int)response.StatusCode,
                        audit,
                        logId,
                        allCandidatesExhausted: lastCandidateIndex >= retryResolutions.Count - 1);
                }
                return new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = (int)response.StatusCode,
                    Content = audit,
                    ErrorCode = code,
                    ErrorMessage = message,
                    Resolution = gatewayResolution,
                    DurationMs = durationMs,
                    LogId = logId,
                };
            }

            // HTTP 200 不等于媒体合成成功。先检查分片终结码、合并音频并生成安全审计，
            // 再更新健康与日志；不能让 base64 音频或被截断的半段音频进入成功记录。
            if (isExchange && _transformerRegistry.Get(resolution.ExchangeTransformerType) is IRawExchangeResponseTransformer rawTransformer)
            {
                var media = rawTransformer.TransformRawResponse(rawBytes, contentType,
                    request.RequestBody ?? new JsonObject(), resolution.ExchangeTransformerConfig);
                responseBody = media.AuditSummary;
                if (!response.IsSuccessStatusCode || !media.Success)
                {
                    return await FailMediaAsync(media.ErrorCode ?? "EXCHANGE_MEDIA_HTTP_FAILED",
                        media.ErrorMessage ?? "语音上游请求失败，诊断信息已记录。", responseBody);
                }
                binaryContent = media.BinaryContent;
                contentType = media.ContentType ?? contentType;
                isBinaryResponse = true;
            }
            else if (IsSpeechRawRequest(request))
            {
                // 原生 OpenAI 风格的音频也有限读：不能先让 HttpClient 全量缓冲，再在业务层拒绝。
                // 成功审计只保存媒体大小和摘要，不把音频正文写入调用日志。
                var exceeded = rawBytes.Length > GatewaySpeechResponseLimits.MaxAudioBytes;
                var audit = new JsonObject
                {
                    ["received_bytes"] = rawBytes.Length,
                    ["original_size_bytes"] = response.Content.Headers.ContentLength,
                    ["content_type"] = contentType,
                    ["response_sha256"] = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(rawBytes)).ToLowerInvariant(),
                    ["media_omitted"] = true,
                    ["truncated"] = exceeded,
                };
                if (exceeded)
                {
                    audit["truncation_reason"] = "response_byte_limit";
                    return await FailMediaAsync("TTS_RESPONSE_TOO_LARGE", "语音服务返回内容超过上限，请缩短文本后重试。", audit.ToJsonString());
                }
                if (response.IsSuccessStatusCode)
                {
                    var hasAudioContentType = contentType.StartsWith("audio/", StringComparison.OrdinalIgnoreCase)
                                              || string.Equals(contentType, "application/octet-stream", StringComparison.OrdinalIgnoreCase);
                    if (binaryContent is not { Length: > 0 } || !hasAudioContentType)
                    {
                        audit["local_error"] = "TTS_RESPONSE_NOT_AUDIO";
                        return await FailMediaAsync("TTS_RESPONSE_NOT_AUDIO", "语音服务未返回有效音频，诊断信息已记录。", audit.ToJsonString());
                    }
                    responseBody = audit.ToJsonString();
                }
            }

            // 7. 更新健康状态
            if (HasTrackedHealthRoute(resolution))
            {
                if (response.IsSuccessStatusCode)
                {
                    await _modelResolver.RecordSuccessAsync(resolution, ct);
                }
                else
                {
                    await RecordRawProviderFailureAsync(
                        resolution,
                        (int)response.StatusCode,
                        responseBody,
                        request,
                        ct);
                }
            }

            // 8. Exchange 响应转换（仅文本响应）
            var finalResponseBody = responseBody;
            if (isExchange && response.IsSuccessStatusCode && !isBinaryResponse)
            {
                try
                {
                    var respTransformer = _transformerRegistry.Get(resolution.ExchangeTransformerType);
                    if (respTransformer != null)
                    {
                        var rawJson = JsonNode.Parse(responseBody!);
                        if (rawJson is JsonObject rawObj)
                        {
                            var transformed = respTransformer.TransformResponse(rawObj, resolution.ExchangeTransformerConfig);
                            finalResponseBody = transformed.ToJsonString();

                            _logger.LogInformation(
                                "[LlmGateway.Exchange] 响应转换完成: Exchange={ExchangeName}",
                                resolution.ExchangeName);
                        }
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex,
                        "[LlmGateway.Exchange] 响应转换失败，返回原始响应: Exchange={ExchangeName}",
                        resolution.ExchangeName);
                    // 转换失败时使用原始响应，不阻断流程
                }
            }

            // 9. 写入日志（完成）
            await FinishRawLogAsync(
                logId, (int)response.StatusCode, finalResponseBody, durationMs, resolution, request, gatewayTransport, ct,
                rawProviderAttempts, LlmCostEvidence.BuildSafeResponseHeaders(
                    response, contentType.Length > 0 ? contentType : "application/json"));

            // 10. 返回响应
            var responseHeaders = new Dictionary<string, string>();
            foreach (var header in response.Headers)
            {
                responseHeaders[header.Key] = string.Join(", ", header.Value);
            }

            if (GatewayBillingFailure.Classify((int)response.StatusCode, responseBody) == null)
                await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(_failoverNotifier, null, null, null, null, _logger, billingAlerts);

            if (!response.IsSuccessStatusCode)
            {
                var errorMsg = TryExtractErrorMessage(responseBody!) ?? $"HTTP {(int)response.StatusCode}";
                if (!ct.IsCancellationRequested)
                {
                    NotifyPoolAllUnavailableViaBarkIfApplicable(
                        request.Context?.TenantId,
                        resolution,
                        request.AppCallerCode,
                        (int)response.StatusCode,
                        errorMsg,
                        logId,
                        allCandidatesExhausted: lastCandidateIndex >= retryResolutions.Count - 1);
                }
                var (rawCode, rawMsg) = IsBillingFailure((int)response.StatusCode, responseBody)
                    ? await HandleBillingFailureAsync(
                        resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                        resolution.ActualModel,
                        (int)response.StatusCode,
                        responseBody!, billingAlerts)
                    : (IsAmbiguousProviderStatus((int)response.StatusCode)
                        && (lastTransportFailure is null || !IsConfirmedNotSent(lastTransportFailure))
                        ? OutcomeUnknownErrorCode : "LLM_ERROR", errorMsg);
                return new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = (int)response.StatusCode,
                    Content = responseBody,
                    ResponseHeaders = responseHeaders,
                    ErrorCode = rawCode,
                    ErrorMessage = rawMsg,
                    Resolution = gatewayResolution,
                    DurationMs = durationMs,
                    LogId = logId
                };
            }

            // 全部媒体/协议/异步轮询校验均通过后，再正式提交口袋充值回血恢复与耗时观测
            await CommitPocketRefillTrialIfNeededAsync(resolution, request.Context?.TenantId, ct);
            if (!string.IsNullOrWhiteSpace(resolution.OfferingId))
            {
                await _modelResolver.RecordOfferingLatencyAsync(resolution.OfferingId, submitDurationMs, ct);
            }
            await TryBindSubmittedAsyncTaskPocketAsync(resolution, request, finalResponseBody);
            gatewayResolution = resolution.ToGatewayResolution(billingAlerts);

            return new GatewayRawResponse
            {
                Success = true,
                StatusCode = (int)response.StatusCode,
                Content = finalResponseBody,
                BinaryContent = binaryContent,
                ContentType = contentType,
                ResponseHeaders = responseHeaders,
                Resolution = gatewayResolution,
                DurationMs = durationMs,
                LogId = logId
            };
        }
        catch (ImageInputException ex)
        {
            return GatewayRawResponse.Fail(ImageInputNormalizer.ErrorCode, ex.Message, 400);
        }
        catch (Exception ex)
        {
            var (msg, code) = ClassifyTransportException(ex, callerCancellation.IsCancellationRequested);
            _logger.LogError(ex, "[LlmGateway.SendRaw] 请求失败 status={Code}", code);
            if (logId != null)
            {
                if (rawProviderAttempts is not null)
                {
                    var pendingSend = rawProviderAttempts.Any(a => a.Stage == "send" && a.EndedAt is null);
                    CompletePendingSendAttempt(rawProviderAttempts, code, (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, msg);
                    if (pendingSend)
                        RecordTransportFailure(rawProviderAttempts, ex, code,
                            (long)(DateTime.UtcNow - startedAt).TotalMilliseconds, msg);
                    await FinishRawLogAsync(
                        logId,
                        code,
                        msg,
                        (long)(DateTime.UtcNow - startedAt).TotalMilliseconds,
                        resolution,
                        request,
                        gatewayTransport,
                        CancellationToken.None,
                        rawProviderAttempts);
                }
                else
                {
                    _logWriter?.MarkError(logId, msg, code);
                }
            }
            var unknown = rawProviderAttempts?.LastOrDefault(a => a.Stage == "send")?.ReachedProvider == true;
            return new GatewayRawResponse
            {
                Success = false, ErrorCode = ex is TaskExecutionAdmissionException task ? task.Code
                    : unknown ? OutcomeUnknownErrorCode : "GATEWAY_ERROR",
                ErrorMessage = unknown ? OutcomeUnknownMessage : msg, StatusCode = code,
                Resolution = resolution.ToGatewayResolution(), LogId = logId,
                DurationMs = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds,
            };
        }
        finally
        {
            if (providerLease is not null)
                await providerLease.DisposeAsync();
        }
    }

    private async Task<GatewayRawResponse> ExecuteDoubaoStreamAsrWithResolutionAsync(
        GatewayRawRequest request,
        ModelResolutionResult resolution,
        GatewayModelResolution gatewayResolution,
        DateTime startedAt,
        CancellationToken ct)
    {
        var wsUrl = ResolveDoubaoStreamAsrUrl(resolution);
        var requestBodyForLog = BuildDoubaoStreamAsrRequestLogBody(request);
        var gatewayTransport = request.Context?.GatewayTransport ?? GatewayTransports.Http;
        var providerAttempts = BuildProviderAttempts(resolution, gatewayTransport);
        // 建连或本地转码失败时尚未提交识别帧，不能把线路名当作厂商型号。
        providerAttempts[^1].Model = string.Empty;
        if (Uri.TryCreate(wsUrl, UriKind.Absolute, out var target))
            RecordRawRoute(providerAttempts[^1], resolution, target);
        var logId = await StartRawLogAsync(request, gatewayResolution, wsUrl, requestBodyForLog, startedAt, ct, providerAttempts[^1]);

        try
        {
            var externalTenant = IsExternalTenant(request.Context?.TenantId);
            if (!TryGetAsrAudioBytes(request, out var audioBytes, out var audioName, out var audioError))
            {
                var duration = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                CompletePendingSendAttempt(providerAttempts, 400, duration, audioError);
                await FinishRawLogAsync(logId, 400, audioError, duration, resolution, request, gatewayTransport, ct, providerAttempts);
                return new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = 400,
                    Content = audioError,
                    ErrorCode = "ASR_AUDIO_MISSING",
                    ErrorMessage = audioError,
                    Resolution = gatewayResolution,
                    DurationMs = duration,
                    LogId = logId
                };
            }

            var (appKey, accessKey) = SplitDoubaoApiKey(resolution.ApiKey, resolution.ExchangeTransformerConfig);
            if (string.IsNullOrWhiteSpace(accessKey))
            {
                var duration = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                var message = "doubao-asr-stream 缺少 Access Key，无法建立 WebSocket ASR 连接。";
                CompletePendingSendAttempt(providerAttempts, 401, duration, message);
                await FinishRawLogAsync(logId, 401, message, duration, resolution, request, gatewayTransport, ct, providerAttempts);
                return new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = 401,
                    Content = message,
                    ErrorCode = "ASR_KEY_MISSING",
                    ErrorMessage = message,
                    Resolution = gatewayResolution,
                    DurationMs = duration,
                    LogId = logId
                };
            }

            _logger.LogInformation(
                "[LlmGateway.DoubaoStreamAsr] 经网关执行 WebSocket ASR appCaller={AppCallerCode} offering={Offering} audio={AudioName} bytes={Bytes}",
                request.AppCallerCode,
                resolution.OfferingId,
                audioName,
                audioBytes.Length);

            if (_invocationAuthority is not null) await _invocationAuthority.AssertCurrentAsync(request.AppCallerCode, request.Context, ct);
            var streamResult = await _doubaoStreamAsr.TranscribeAsync(
                wsUrl,
                appKey,
                accessKey,
                audioBytes,
                resolution.ExchangeTransformerConfig,
                ct,
                requirePublicPinnedWebSocket: externalTenant,
                upstreamProxy: resolution.UpstreamProxy);

            // 本地转码失败或握手前拒绝没有提交识别帧，不计作已发送。
            if (streamResult.RecognitionRequestSent || streamResult.Success)
            {
                MarkLastSendAttemptReachedProvider(providerAttempts, resolution.OfferingId);
                providerAttempts[^1].Model = DoubaoAsrTransformer.ModelName;
            }

            var endedAt = DateTime.UtcNow;
            var durationMs = (long)(endedAt - startedAt).TotalMilliseconds;
            var statusCode = streamResult.Success ? 200 : 502;
            var content = BuildDoubaoStreamAsrVerboseJson(streamResult);
            CompletePendingSendAttempt(
                providerAttempts,
                statusCode,
                durationMs,
                streamResult.Success ? null : streamResult.Error ?? streamResult.Diagnostic.FriendlyError);

            if (HasTrackedHealthRoute(resolution))
            {
                if (streamResult.Success)
                    await _modelResolver.RecordSuccessAsync(resolution, ct);
                else
                    await _modelResolver.RecordFailureAsync(resolution, ct);
            }

            await FinishRawLogAsync(logId, statusCode, content, durationMs, resolution, request, gatewayTransport, ct, providerAttempts);

            var headers = new Dictionary<string, string>
            {
                ["x-gateway-exchange-protocol"] = "websocket",
                ["x-gateway-transformer"] = "doubao-asr-stream",
            };

            if (!streamResult.Success)
            {
                var message = streamResult.Error
                    ?? streamResult.Diagnostic.FriendlyError
                    ?? "豆包 WebSocket ASR 调用失败";
                return new GatewayRawResponse
                {
                    Success = false,
                    StatusCode = statusCode,
                    Content = content,
                    ContentType = "application/json",
                    ResponseHeaders = headers,
                    ErrorCode = "DOUBAO_STREAM_ASR_FAILED",
                    ErrorMessage = message,
                    Resolution = gatewayResolution,
                    DurationMs = durationMs,
                    LogId = logId
                };
            }

            return new GatewayRawResponse
            {
                Success = true,
                StatusCode = 200,
                Content = content,
                ContentType = "application/json",
                ResponseHeaders = headers,
                Resolution = gatewayResolution,
                DurationMs = durationMs,
                LogId = logId
            };
        }
        catch (Exception ex)
        {
            var (msg, code) = ClassifyTransportException(ex, ct.IsCancellationRequested);
            _logger.LogError(ex, "[LlmGateway.DoubaoStreamAsr] 请求失败 status={Code}", code);
            if (logId != null)
            {
                var duration = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds;
                CompletePendingSendAttempt(providerAttempts, code, duration, msg);
                await FinishRawLogAsync(
                    logId,
                    code,
                    msg,
                    duration,
                    resolution,
                    request,
                    gatewayTransport,
                    CancellationToken.None,
                    providerAttempts);
            }
            return GatewayRawResponse.Fail(ex is TaskExecutionAdmissionException task ? task.Code : "GATEWAY_ERROR", msg, code);
        }
    }

    private static string ResolveDoubaoStreamAsrUrl(ModelResolutionResult resolution)
    {
        if (resolution.ExchangeTransformerConfig != null
            && resolution.ExchangeTransformerConfig.TryGetValue("wsUrl", out var configured)
            && !string.IsNullOrWhiteSpace(configured?.ToString()))
        {
            return configured.ToString()!;
        }

        if (!string.IsNullOrWhiteSpace(resolution.ApiUrl))
            return resolution.ApiUrl!;

        return "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel";
    }

    private static (string AppKey, string AccessKey) SplitDoubaoApiKey(
        string? apiKey,
        Dictionary<string, object>? config)
    {
        var configuredAppKey = config?.GetValueOrDefault("appKey")?.ToString() ?? "";
        var raw = apiKey ?? "";
        if (raw.Contains('|', StringComparison.Ordinal))
        {
            var parts = raw.Split('|', 2);
            return (parts[0], parts[1]);
        }

        return (configuredAppKey, raw);
    }

    private static bool TryGetAsrAudioBytes(
        GatewayRawRequest request,
        out byte[] audioBytes,
        out string audioName,
        out string error)
    {
        if (request.MultipartFiles is { Count: > 0 })
        {
            var entry = request.MultipartFiles.TryGetValue("file", out var named)
                ? named
                : request.MultipartFiles.Values.First();
            audioBytes = entry.Content;
            audioName = entry.FileName;
            error = "";
            return audioBytes.Length > 0;
        }

        if (request.RequestBody != null)
        {
            var base64 = TryGetString(request.RequestBody, "audio_data")
                         ?? TryGetString(request.RequestBody, "audioData")
                         ?? TryGetString(request.RequestBody, "file_data")
                         ?? TryGetString(request.RequestBody, "fileData");
            if (!string.IsNullOrWhiteSpace(base64))
            {
                try
                {
                    audioBytes = Convert.FromBase64String(base64);
                    audioName = TryGetString(request.RequestBody, "file_name")
                                ?? TryGetString(request.RequestBody, "fileName")
                                ?? "audio.wav";
                    error = "";
                    return audioBytes.Length > 0;
                }
                catch (FormatException)
                {
                    audioBytes = [];
                    audioName = "";
                    error = "doubao-asr-stream RequestBody.audio_data 不是合法 base64。";
                    return false;
                }
            }
        }

        audioBytes = [];
        audioName = "";
        error = "doubao-asr-stream 需要 multipart file 或 RequestBody.audio_data。";
        return false;
    }

    private static string? TryGetString(JsonObject body, string key)
        => body.TryGetPropertyValue(key, out var node) ? node?.GetValue<string>() : null;

    private static string BuildDoubaoStreamAsrRequestLogBody(GatewayRawRequest request)
    {
        var fileCount = request.MultipartFiles?.Count ?? request.MultipartFileRefs?.Count ?? 0;
        var fields = request.MultipartFields?.Keys.OrderBy(x => x).ToArray() ?? [];
        var bodyKeys = request.RequestBody?.Select(kv => kv.Key).OrderBy(x => x).ToArray() ?? [];
        return JsonSerializer.Serialize(new
        {
            protocol = "doubao-asr-stream",
            isMultipart = request.IsMultipart,
            fileCount,
            fields,
            bodyKeys,
        });
    }

    internal static string BuildDoubaoStreamAsrVerboseJson(StreamAsrResult result)
    {
        // 原始帧和执行器解析的分段是同一份语音的两种表示，只消费一份。
        var text = result.FullText;
        var source = result.Segments;
        // 旧执行器的分段只有时长，仍从原始快照恢复绝对时间和说话人。
        if (result.Responses.Count > 0 && !source.Any(s => s.StartSec.HasValue))
        {
            var snapshot = DoubaoStreamAsrService.ExtractFinalSnapshot(result.Responses);
            if (snapshot.Segments.Count > 0)
                (text, source) = snapshot;
        }
        if (source.Count == 0 && !string.IsNullOrWhiteSpace(text))
            source = [new StreamAsrSegment { Text = text }];

        var segments = new JsonArray();
        var cursor = 0.0;
        foreach (var item in source)
        {
            if (string.IsNullOrWhiteSpace(item.Text)) continue;
            var startSec = item.StartSec ?? cursor;
            var endSec = startSec + Math.Max(0, item.DurationSec);
            cursor = endSec;
            var segment = new JsonObject
            {
                ["id"] = segments.Count,
                ["seek"] = 0,
                ["start"] = startSec,
                ["end"] = endSec,
                ["text"] = item.Text.Trim(),
            };
            if (!string.IsNullOrWhiteSpace(item.SpeakerId))
                segment["speaker"] = item.SpeakerId;
            segments.Add(segment);
        }

        var root = new JsonObject
        {
            ["text"] = text ?? "",
            ["segments"] = segments,
            ["language"] = "zh",
            ["gateway"] = new JsonObject
            {
                ["provider"] = "doubao",
                ["protocol"] = "websocket",
                ["success"] = result.Success,
                ["error"] = result.Error,
                ["diagnostic"] = JsonSerializer.SerializeToNode(result.Diagnostic),
            },
        };

        return root.ToJsonString();
    }

    /// <inheritdoc />
    public async Task<GatewayModelResolution> ResolveModelAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
    {
        if (!TryValidateAppCaller(appCallerCode, modelType, out var error))
        {
            return new GatewayModelResolution
            {
                Success = false,
                ErrorMessage = error,
                ResolutionType = "NotFound"
            };
        }

        var result = await _modelResolver.ResolveAsync(appCallerCode, modelType, expectedModel, pinnedPlatformId, pinnedModelId, ct);
        return result.ToGatewayResolution();
    }

    /// <inheritdoc />
    public async Task<GatewayModelResolution> ResolveModelMetadataAsync(
        string appCallerCode,
        string modelType,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null,
        CancellationToken ct = default)
    {
        if (!TryValidateAppCaller(appCallerCode, modelType, out var error))
            return new GatewayModelResolution { Success = false, ErrorMessage = error, ResolutionType = "NotFound" };

        var result = await _modelResolver.ResolveMetadataAsync(
            appCallerCode, modelType, expectedModel, pinnedPlatformId, pinnedModelId, ct);
        return result.ToGatewayResolution();
    }

    /// <inheritdoc />
    public async Task<GatewayModelResolution> ResolveOfferingAsync(
        string appCallerCode,
        string modelType,
        string offeringId,
        CancellationToken ct = default)
    {
        if (!TryValidateAppCaller(appCallerCode, modelType, out var error))
        {
            return new GatewayModelResolution
            {
                Success = false,
                ErrorMessage = error,
                ResolutionType = "NotFound",
            };
        }

        var result = await _modelResolver.ResolveOfferingAsync(
            appCallerCode,
            modelType,
            offeringId,
            ct);
        return result.ToGatewayResolution();
    }

    /// <inheritdoc />
    public async Task<List<AvailableModelPool>> GetAvailablePoolsAsync(
        string appCallerCode,
        string modelType,
        CancellationToken ct = default)
    {
        if (!TryValidateAppCaller(appCallerCode, modelType, out var error))
        {
            _logger.LogWarning("[LlmGateway] Invalid appCallerCode for GetAvailablePoolsAsync: {Error}", error);
            return new List<AvailableModelPool>();
        }

        return await _modelResolver.GetAvailablePoolsAsync(appCallerCode, modelType, ct);
    }

    #region Private Methods

    /// <summary>
    /// 将 URL 模版中的 {model} 占位符替换为实际模型 ID。
    /// 用于 Exchange 模式下一个中继承接多个模型（如 Gemini 原生协议）。
    /// 不含占位符时原样返回，保证旧数据零影响。
    /// </summary>
    public static string ResolveEndpointTemplate(string urlTemplate, string? actualModel)
    {
        if (string.IsNullOrWhiteSpace(urlTemplate) || string.IsNullOrWhiteSpace(actualModel))
            return urlTemplate;

        if (!urlTemplate.Contains("{model}", StringComparison.Ordinal))
            return urlTemplate;

        // Uri.EscapeDataString 保证 model 名里的特殊字符（极少但有可能）不破坏 URL
        var encoded = Uri.EscapeDataString(actualModel);
        return urlTemplate.Replace("{model}", encoded, StringComparison.Ordinal);
    }

    /// <summary>
    /// OpenRouter 应用归属：通过 HTTP-Referer + X-OpenRouter-Title header 告诉 OpenRouter 本次调用来自哪个 AppCaller。
    /// 仅在 ApiUrl 指向 openrouter.ai 时注入，避免污染其他严格校验 header/body 的上游（DeepSeek、通义、
    /// Claude 原生、各类中转站等）。body 不动，彻底规避未知字段导致 400 的风险。
    /// </summary>
    private void ApplyOpenRouterAttribution(
        HttpRequestMessage httpRequest,
        string? apiUrl,
        string appCallerCode)
    {
        OpenRouterAttribution.Apply(httpRequest, apiUrl, appCallerCode, _openRouterReferer);
    }

    /// <summary>
    /// 把 HttpClient / 流式读取阶段抛出的异常分类为 (人类可读错误, HTTP 风格状态码)。
    /// 目的：让 llmrequestlogs 里的 StatusCode + Error 能体现真实故障类型，
    /// 避免被 Watchdog 5 分钟兜底成 "TIMEOUT"/status=null 的观测黑洞。
    /// - TaskCanceled / OperationCanceled（非 caller 取消）→ 504（上游超时）
    /// - HttpRequestException → 502（网络层失败）
    /// - 其他 → 500
    /// </summary>
    private static (string Message, int StatusCode) ClassifyTransportException(Exception ex, bool callerCancelled)
    {
        if (callerCancelled)
        {
            return ("caller 已取消", 499);
        }

        return ex switch
        {
            TaskExecutionAdmissionException task => (task.Message, task.StatusCode),
            TaskCanceledException => ("上游超时未响应（HttpClient timeout）", 504),
            OperationCanceledException => ("上游超时未响应", 504),
            HttpRequestException http => ($"网络请求失败：{http.Message}", 502),
            _ => ($"传输层异常：{ex.Message}", 500)
        };
    }

    /// <summary>
    /// 按文件魔数判断响应体是否为二进制——兜底「下游把二进制 Content-Type 标成 application/json/text」
    /// 的情况（OpenRouter 视频下载即此坑）。覆盖 mp4/mov、png、jpeg、gif、webp 及「标称文本却以 NUL 开头」。
    /// </summary>
    private static bool LooksBinary(byte[] data, string contentType)
    {
        if (data == null || data.Length < 4) return false;
        // mp4 / mov：ftyp box 在偏移 4
        if (data.Length >= 12 && data[4] == (byte)'f' && data[5] == (byte)'t' && data[6] == (byte)'y' && data[7] == (byte)'p') return true;
        // png
        if (data.Length >= 8 && data[0] == 0x89 && data[1] == (byte)'P' && data[2] == (byte)'N' && data[3] == (byte)'G') return true;
        // jpeg
        if (data.Length >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF) return true;
        // gif
        if (data.Length >= 4 && data[0] == (byte)'G' && data[1] == (byte)'I' && data[2] == (byte)'F' && data[3] == (byte)'8') return true;
        // webp (RIFF....WEBP)
        if (data.Length >= 12 && data[0] == (byte)'R' && data[1] == (byte)'I' && data[2] == (byte)'F' && data[3] == (byte)'F'
            && data[8] == (byte)'W' && data[9] == (byte)'E' && data[10] == (byte)'B' && data[11] == (byte)'P') return true;
        // 标称为文本/JSON 却以 NUL 字节开头 = 实为二进制（JSON/文本绝不会以 \0 起始）
        if ((contentType.Contains("json", StringComparison.OrdinalIgnoreCase) || contentType.Contains("text", StringComparison.OrdinalIgnoreCase))
            && data[0] == 0x00) return true;
        return false;
    }

    /// <summary>
    /// 判断上游错误是否为「额度用尽 / key 限额」类（OpenRouter "Key limit exceeded"、402 Payment Required、
    /// "insufficient credits/quota exceeded/billing" 等）。命中后走专门错误码 + 主动站内告警，便于及时提醒。
    /// </summary>
    private static bool IsQuotaExceeded(int statusCode, string? rawMessage)
        => PrdAgent.GatewayTransport.UpstreamQuotaPolicy.IsExceeded(statusCode, rawMessage);
    private static void CaptureBillingAlert(List<GatewayBillingAlert> alerts, ModelResolutionResult resolution, int statusCode, string? body)
    {
        if (GatewayBillingFailure.Classify(statusCode, body) is not { } billing) return;
        var alert = new GatewayBillingAlert(billing.Code, resolution.ActualPlatformName ?? resolution.ActualPlatformId, resolution.ActualModel);
        if (!alerts.Contains(alert)) alerts.Add(alert);
    }

    private static bool IsBillingFailure(int statusCode, string? rawMessage)
        => GatewayBillingFailure.Classify(statusCode, rawMessage) != null;

    /// <summary>
    /// 命中额度用尽时：发专门错误码 + 触发主动站内告警（去重，复用 IPoolFailoverNotifier）。
    /// 必须 await——IPoolFailoverNotifier 是 Scoped、持有 scoped MongoDbContext，fire-and-forget 在
    /// request/stream scope 释放后 upsert 会被取消或 off-thread 失败，恰在 402/额度用尽时丢告警（Codex review）。
    /// 用 CancellationToken.None 确保 scope 存活期内写完，告警失败不阻断主流程。
    /// </summary>
    private async Task<(string Code, string Message)> HandleBillingFailureAsync(
        string? platformName,
        string? modelName,
        int statusCode,
        string rawMessage,
        IReadOnlyList<GatewayBillingAlert>? billingAlerts = null)
    {
        var failure = GatewayBillingFailure.Classify(statusCode, rawMessage)
            ?? throw new InvalidOperationException("账单失败必须先有明确的上游判据");
        await GatewayQuotaAlertPolicy.NotifyIfNeededAsync(
            _failoverNotifier, failure.Code, failure.UserMessage, platformName, modelName, _logger, billingAlerts);
        _logger.LogWarning("[LlmGateway] 上游 AI 服务{Reason}: platform={Platform} model={Model}",
            failure.Reason, platformName, modelName);
        return (failure.Code, failure.UserMessage);
    }

    /// <summary>
    /// 根据认证方案设置 HTTP 请求头
    /// </summary>
    private static void SetAuthHeader(HttpRequestMessage httpRequest, string authScheme, string apiKey)
    {
        switch (authScheme.ToLowerInvariant())
        {
            case "x-api-key":
            case "xapikey":
                httpRequest.Headers.TryAddWithoutValidation("x-api-key", apiKey);
                break;
            case "x-goog-api-key":
            case "xgoogapikey":
                // Google Gemini 原生协议认证头
                httpRequest.Headers.TryAddWithoutValidation("x-goog-api-key", apiKey);
                break;
            case "key":
                httpRequest.Headers.Authorization =
                    new System.Net.Http.Headers.AuthenticationHeaderValue("Key", apiKey);
                break;
            case "doubaotts":
            case "doubao-tts":
                var ttsParts = apiKey.Split('|', 2);
                if (ttsParts.Length != 2 || ttsParts.Any(string.IsNullOrWhiteSpace))
                    throw new ArgumentException("豆包 TTS 双凭据认证需要 AppID|AccessToken；新版单密钥请选择 XApiKey。");
                httpRequest.Headers.TryAddWithoutValidation("X-Api-App-Id", ttsParts[0]);
                httpRequest.Headers.TryAddWithoutValidation("X-Api-Access-Key", ttsParts[1]);
                break;
            case "doubao-asr":
                // 豆包 ASR 认证：apiKey 格式 "appId|accessToken"
                // Resource-Id / Request-Id / Sequence 由转换器 GetExtraHeaders 提供
                var parts = apiKey.Split('|', 2);
                var appId = parts.Length > 1 ? parts[0] : "";
                var accessToken = parts.Length > 1 ? parts[1] : apiKey;
                httpRequest.Headers.TryAddWithoutValidation("X-Api-App-Key", appId);
                httpRequest.Headers.TryAddWithoutValidation("X-Api-Access-Key", accessToken);
                break;
            default: // "bearer" or anything else
                httpRequest.Headers.Authorization =
                    new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", apiKey);
                break;
        }
    }

    private static string GetDefaultAuthSchemeForResolution(ModelResolutionResult resolution)
    {
        var protocol = string.IsNullOrWhiteSpace(resolution.Protocol)
            ? resolution.PlatformType
            : resolution.Protocol;
        var normalized = protocol?.Trim().ToLowerInvariant();

        return normalized switch
        {
            "claude" or "anthropic" => "x-api-key",
            "google" or "gemini" => "x-goog-api-key",
            _ => "Bearer"
        };
    }

    private static string NormalizeProfileTestProtocol(string protocol)
    {
        var normalized = protocol.Trim().ToLowerInvariant();
        return normalized switch
        {
            "anthropic" => "claude",
            "openai-compatible" => "openai",
            "gemini" => "google",
            _ => normalized
        };
    }

    private static void ApplyRequiredProviderHeaders(HttpRequestMessage httpRequest, ModelResolutionResult resolution)
    {
        var protocol = string.IsNullOrWhiteSpace(resolution.Protocol)
            ? resolution.PlatformType
            : resolution.Protocol;
        var normalized = protocol?.Trim().ToLowerInvariant();

        if (normalized is "claude" or "anthropic")
        {
            httpRequest.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
        }
    }

    private static bool HttpMethodAllowsEmptyBody(string? method)
    {
        var normalized = (method ?? "POST").Trim().ToUpperInvariant();
        return normalized is "GET" or "HEAD";
    }

    private static string NormalizeMultipartSendFieldName(string fieldName)
    {
        if (string.Equals(fieldName, "image[]", StringComparison.Ordinal)
            || IsIndexedMultipartArrayField(fieldName, "image"))
        {
            return "image[]";
        }

        return fieldName;
    }

    private static string BuildMultipartRequestBodyForLog(GatewayRawRequest request, string endpoint)
    {
        var files = new JsonArray();
        foreach (var (fieldName, file) in request.MultipartFiles?.AsEnumerable()
                     ?? Enumerable.Empty<KeyValuePair<string, (string FileName, byte[] Content, string MimeType)>>())
        {
            files.Add(new JsonObject
            {
                ["field"] = NormalizeMultipartSendFieldName(fieldName),
                ["mime_type"] = file.MimeType,
                ["file_extension"] = Path.GetExtension(file.FileName),
                ["size_bytes"] = file.Content.LongLength,
                ["sha256"] = Convert.ToHexString(
                    System.Security.Cryptography.SHA256.HashData(file.Content)).ToLowerInvariant(),
            });
        }

        var fieldNames = new JsonArray();
        foreach (var fieldName in request.MultipartFields?.Keys.OrderBy(value => value)
                     ?? Enumerable.Empty<string>())
        {
            fieldNames.Add(fieldName);
        }

        return new JsonObject
        {
            ["content_type"] = "multipart/form-data",
            ["endpoint_path"] = Uri.TryCreate(endpoint, UriKind.Absolute, out var endpointUri)
                ? endpointUri.AbsolutePath
                : endpoint,
            ["field_names"] = fieldNames,
            ["file_count"] = files.Count,
            ["files"] = files,
        }.ToJsonString();
    }

    private static bool IsIndexedMultipartArrayField(string fieldName, string root)
    {
        var prefix = root + "[";
        if (!fieldName.StartsWith(prefix, StringComparison.Ordinal) || !fieldName.EndsWith("]", StringComparison.Ordinal))
            return false;

        var inner = fieldName.Substring(prefix.Length, fieldName.Length - prefix.Length - 1);
        return inner.Length > 0 && inner.All(char.IsDigit);
    }

    /// <summary>
    /// 将 multipart 请求的字段和文件合并为 JSON 对象，供 Exchange 转换器使用。
    /// MultipartFields → JSON 属性，MultipartFiles 中的图片 → base64 data URI 放入 image_urls。
    /// </summary>
    private static JsonObject ConsolidateMultipartToJson(GatewayRawRequest request)
    {
        var body = new JsonObject();

        // 合并 MultipartFields 到 JSON
        if (request.MultipartFields != null)
        {
            foreach (var (key, value) in request.MultipartFields)
            {
                if (string.Equals(key, "model", StringComparison.OrdinalIgnoreCase))
                    continue; // model 由 Gateway 调度管理，不透传

                body[key] = value switch
                {
                    int i => JsonValue.Create(i),
                    long l => JsonValue.Create(l),
                    double d => JsonValue.Create(d),
                    float f => JsonValue.Create(f),
                    bool b => JsonValue.Create(b),
                    string s => JsonValue.Create(s),
                    _ => JsonValue.Create(value?.ToString())
                };
            }
        }

        // 将 MultipartFiles 中的图片转换为 base64 data URI，放入 image_urls
        if (request.MultipartFiles is { Count: > 0 })
        {
            var imageUrls = new JsonArray();
            foreach (var (_, fileInfo) in request.MultipartFiles)
            {
                var base64 = Convert.ToBase64String(fileInfo.Content);
                var dataUri = $"data:{fileInfo.MimeType};base64,{base64}";
                imageUrls.Add(dataUri);
            }
            body["image_urls"] = imageUrls;
        }

        return body;
    }

    /// <summary>
    /// 尝试向请求失败的用户发送故障通知；写入失败不阻断主流程。
    /// </summary>
    private async Task TryNotifyUserFailureAsync(GatewayRequest request, ModelResolutionResult resolution)
    {
        try
        {
            // A pool health probe cannot establish that an administrator approved this model.
            // Keep the precise request rejection; do not create an incident that a probe can close.
            if (resolution.FailureCode == GatewayRouteFailure.ModelNotInCatalog)
                return;

            var userId = request.Context?.UserId;
            if (string.IsNullOrWhiteSpace(userId) || _failoverNotifier == null)
                return;

            await _failoverNotifier.NotifyUserFailureAsync(
                userId, request.ModelType,
                resolution.OriginalPoolName ?? resolution.ModelGroupName ?? "所选模型",
                CancellationToken.None,
                poolId: resolution.OriginalPoolId ?? resolution.ModelGroupId ?? resolution.FailureModelPoolId);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "[LlmGateway] 发送用户故障通知失败");
        }
    }

    /// <summary>
    /// 请求体是否携带非空的 tools 数组（函数调用）。供 G4 能力软门判断。
    /// </summary>
    private static bool RequestHasTools(System.Text.Json.Nodes.JsonObject requestBody)
        => requestBody.TryGetPropertyValue("tools", out var tools)
           && tools is System.Text.Json.Nodes.JsonArray arr && arr.Count > 0;

    private static void ApplyOpenAiChatCompletionsCompatibility(JsonObject requestBody, ModelResolutionResult resolution, GatewayRequestContext? context)
    {
        if (!UsesOpenAiProtocol(resolution) || requestBody["messages"] is not JsonArray)
            return;

        // reasoning_effort: "none" 只有 5.6 认，别往 5.0–5.5 上塞。
        if (IsGpt56FamilyModel(resolution.ActualModel) && !requestBody.ContainsKey("reasoning_effort"))
            requestBody["reasoning_effort"] = "none";

        // 普通业务客户端带有默认采样参数；o 系列不接受这些参数。
        // strict-require 的显式意图保留给能力闸拒绝，不能静默丢弃后执行。
        if (IsKnownOSeriesModel(resolution.ActualModel) && !IsStrictParameterPolicy(context))
            foreach (var field in UnsupportedOSeriesParameters(resolution.ActualModel))
                requestBody.Remove(field);

        // 已确认的 GPT-6.1/6.2 Sol 线路不接受默认采样字段；strict-require 仍由能力闸报告。
        // https://developers.openai.com/api/docs/guides/latest-model
        if (IsSolWithResponsesOnlyTools(resolution.ActualModel) && !IsStrictParameterPolicy(context))
            foreach (var field in SolUnsupportedChatSamplingParameters)
                requestBody.Remove(field);

        // Astra 聊天仅接受默认温度 1。普通客户端会自动附带其他温度，严格请求由能力闸校验。
        if (IsAstra(resolution.ActualModel) && !IsStrictParameterPolicy(context))
            requestBody.Remove("temperature");

        // GPT-5、指定的 Sol 和 Astra 型号以及已确认的 o 系列使用 max_completion_tokens。
        // 走共用的那一份，别在这里再写一遍（两份必然漂移，而漂移的表现是上游 400）。
        NormalizeOpenAiChatTokenField(requestBody, resolution);
    }

    private static bool UsesOpenAiProtocol(ModelResolutionResult resolution)
    {
        var protocol = string.IsNullOrWhiteSpace(resolution.Protocol)
            ? resolution.PlatformType
            : resolution.Protocol;
        return string.Equals(protocol, "openai", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsAstra(string? model)
        => NormalizeModelLeaf(model) == "gpt-6.3-astra";

    private static bool IsGpt56FamilyModel(string? model)
        => NormalizeModelLeaf(model) is var normalized
           && (normalized == "gpt-5.6" || normalized.StartsWith("gpt-5.6-", StringComparison.Ordinal));

    /// <summary>
    /// 整个 GPT-5 家族（5、5.1、5.2、5.4、5.5、5.6…，含 -mini/-nano/日期快照）。
    ///
    /// 与 <see cref="IsGpt56FamilyModel"/> 分开是因为两件事的适用范围本来就不同：
    /// `max_tokens` → `max_completion_tokens` 是**整个 GPT-5 家族**都要求的（OpenAI 对
    /// 全家族都返回 "Unsupported parameter: 'max_tokens' is not supported with this model"），
    /// 而注入 `reasoning_effort: "none"` 只有 5.6 认。此前两件事共用 5.6 那一个判据，
    /// 于是 5.0–5.5 全部拿着 max_tokens 发出去，逐个 400——实测对话默认池里有 18 个成员
    /// 因此永远调不通，而「向我提问」恰恰固定发 max_tokens=2048。
    /// </summary>
    private static bool IsGpt5FamilyModel(string? model)
        => NormalizeModelLeaf(model) is var normalized
           && (normalized == "gpt-5" || normalized.StartsWith("gpt-5-", StringComparison.Ordinal)
               || normalized.StartsWith("gpt-5.", StringComparison.Ordinal));

    private static bool IsSolWithResponsesOnlyTools(string? model)
        => NormalizeModelLeaf(model) is "gpt-6.1-sol" or "gpt-6.2-sol";

    private static string SolChatToolErrorCode(string? model)
        => NormalizeModelLeaf(model) == "gpt-6.2-sol"
            ? "GPT62_TOOLS_REQUIRE_RESPONSES"
            : "GPT61_TOOLS_REQUIRE_RESPONSES";

    private static readonly string[] SolUnsupportedChatSamplingParameters =
        ["temperature", "top_p", "logprobs", "top_logprobs"];

    private static bool UsesCompletionTokenBudget(string? model)
        => IsGpt5FamilyModel(model) || IsKnownOSeriesModel(model) || IsSolWithResponsesOnlyTools(model)
           || IsAstra(model);

    // 仅描述已确认型号的预算与采样规则，不承诺旧型号的 role/stream 等完整协议兼容。
    // 仅接受原名与合法日期快照，不能凭 o 前缀猜未来协议。
    private static bool IsKnownOSeriesModel(string? model)
    {
        var leaf = NormalizeModelLeaf(model);
        return new[] { "o1", "o1-mini", "o1-preview", "o3", "o3-mini", "o4-mini" }
            .Any(family => IsExactOrDatedModel(leaf, family));
    }

    private static bool IsExactOrDatedModel(string leaf, string family)
    {
        if (leaf == family) return true;
        if (leaf.StartsWith(family + "-", StringComparison.Ordinal)
            && DateOnly.TryParseExact(leaf[(family.Length + 1)..], "yyyy-MM-dd",
                System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out _))
            return true;
        return false;
    }

    private static IEnumerable<string> UnsupportedOSeriesParameters(string? model)
    {
        yield return "temperature";
        yield return "top_p";
        yield return "presence_penalty";
        yield return "frequency_penalty";
        yield return "logprobs";
        yield return "top_logprobs";
        yield return "logit_bias";
        var leaf = NormalizeModelLeaf(model);
        // 官方只明确这两条型号不支持 stop；不能把 o3-mini 的显式停止条件也丢掉。
        if (IsExactOrDatedModel(leaf, "o3") || IsExactOrDatedModel(leaf, "o4-mini"))
            yield return "stop";
    }

    /// <summary>去掉 `openai/` 这类 provider 前缀，只留模型名本身。</summary>
    private static string NormalizeModelLeaf(string? model)
    {
        var normalized = (model ?? string.Empty).Trim().ToLowerInvariant();
        var slash = normalized.LastIndexOf('/');
        if (slash >= 0 && slash < normalized.Length - 1)
            normalized = normalized[(slash + 1)..];
        return normalized;
    }

    private static bool IsChatCompletionsEndpoint(string? endpointPath)
        => !string.IsNullOrWhiteSpace(endpointPath)
           && endpointPath.Contains("chat/completions", StringComparison.OrdinalIgnoreCase);

    private static bool HasIncompatibleGpt56ToolReasoning(JsonObject requestBody, ModelResolutionResult resolution)
    {
        if (!UsesOpenAiProtocol(resolution)
            || !IsGpt56FamilyModel(resolution.ActualModel)
            || !RequestHasTools(requestBody))
        {
            return false;
        }

        return !requestBody.TryGetPropertyValue("reasoning_effort", out var effort)
               || effort is not JsonValue effortValue
               || !effortValue.TryGetValue<string>(out var effortText)
               || !string.Equals(effortText, "none", StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryBuildCapabilityFailure(GatewayRequest request, ModelResolutionResult resolution, JsonObject requestBody, out GatewayResponse? error, IReadOnlySet<string>? suppliedParameterNames = null)
    {
        error = null;
        var strict = IsStrictParameterPolicy(request.Context);

        if (TryBuildStrictDroppedParameterFailure(request.Context, out var droppedError))
        {
            error = droppedError;
            return true;
        }

        if (TryBuildStrictParameterCapabilityFailure(request.Context, resolution, requestBody, out var parameterError, suppliedParameterNames))
        {
            error = parameterError;
            return true;
        }

        if (UsesOpenAiProtocol(resolution) && IsSolWithResponsesOnlyTools(resolution.ActualModel) && RequestHasTools(requestBody))
        {
            error = GatewayResponse.Fail(SolChatToolErrorCode(resolution.ActualModel),
                "所选模型需要通过 Responses API 使用工具，请切换已配置的 Responses 线路。", 400);
            return true;
        }

        if (HasIncompatibleGpt56ToolReasoning(requestBody, resolution))
        {
            error = GatewayResponse.Fail(
                "GPT56_TOOLS_REQUIRE_REASONING_NONE",
                $"模型 {resolution.ActualModel} 通过 Chat Completions 调用函数工具时 reasoning_effort 必须为 none；需要推理与工具并用时请改用 Responses API。",
                400);
            return true;
        }

        if (RequestHasTools(requestBody) && CapabilityRejected(resolution.SupportsFunctionCalling, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsFunctionCalling == false ? "FUNCTION_CALLING_UNSUPPORTED" : "FUNCTION_CALLING_UNVERIFIED",
                resolution.SupportsFunctionCalling == false
                    ? $"模型 {resolution.ActualModel} 未声明支持函数调用（function_calling），请改用支持函数调用的模型或移除 tools。"
                    : $"strict-require 要求函数调用（function_calling）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持的模型。",
                400);
            return true;
        }

        if (RequestNeedsVision(request.ModelType, requestBody, hasMultipartImage: false)
            && CapabilityRejected(resolution.SupportsVision, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsVision == false ? "VISION_UNSUPPORTED" : "VISION_UNVERIFIED",
                resolution.SupportsVision == false
                    ? $"模型 {resolution.ActualModel} 未声明支持视觉输入（vision/image_input），请改用视觉模型或移除图片输入。"
                    : $"strict-require 要求视觉输入（vision/image_input）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持的视觉模型。",
                400);
            return true;
        }
        if (RequestNeedsImageGeneration(request.ModelType, requestBody, endpointPath: null)
            && CapabilityRejected(resolution.SupportsImageGeneration, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsImageGeneration == false ? "IMAGE_GENERATION_UNSUPPORTED" : "IMAGE_GENERATION_UNVERIFIED",
                resolution.SupportsImageGeneration == false
                    ? $"模型 {resolution.ActualModel} 未声明支持图片生成（image_generation），请改用生图模型。"
                    : $"strict-require 要求图片生成（image_generation）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持的生图模型。",
                400);
            return true;
        }
        if (IsThinkingEffective(request.IncludeThinking, request.ModelType)
            && CapabilityRejected(resolution.SupportsThinking, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsThinking == false ? "THINKING_UNSUPPORTED" : "THINKING_UNVERIFIED",
                resolution.SupportsThinking == false
                    ? $"模型 {resolution.ActualModel} 未声明支持 thinking/reasoning 输出，请关闭 thinking 或改用支持推理输出的模型。"
                    : $"strict-require 要求 thinking/reasoning 输出能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持推理输出的模型。",
                400);
            return true;
        }
        if (RequestNeedsStructuredOutput(requestBody)
            && CapabilityRejected(resolution.SupportsStructuredOutput, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsStructuredOutput == false ? "STRUCTURED_OUTPUT_UNSUPPORTED" : "STRUCTURED_OUTPUT_UNVERIFIED",
                resolution.SupportsStructuredOutput == false
                    ? $"模型 {resolution.ActualModel} 未声明支持结构化输出（json_schema/json_object），请改用支持结构化输出的模型或移除 response_format。"
                    : $"strict-require 要求结构化输出（json_schema/json_object）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持结构化输出的模型。",
                400);
            return true;
        }
        if (RequestNeedsLogprobs(requestBody)
            && CapabilityRejected(resolution.SupportsLogprobs, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsLogprobs == false ? "LOGPROBS_UNSUPPORTED" : "LOGPROBS_UNVERIFIED",
                resolution.SupportsLogprobs == false
                    ? $"模型 {resolution.ActualModel} 未声明支持 logprobs/top_logprobs，请改用支持 token logprobs 的模型或移除相关参数。"
                    : $"strict-require 要求 logprobs/top_logprobs 能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持 token logprobs 的模型。",
                400);
            return true;
        }
        if (RequestNeedsParallelToolCalls(requestBody)
            && CapabilityRejected(resolution.SupportsParallelToolCalls, strict))
        {
            error = GatewayResponse.Fail(
                resolution.SupportsParallelToolCalls == false ? "PARALLEL_TOOL_CALLS_UNSUPPORTED" : "PARALLEL_TOOL_CALLS_UNVERIFIED",
                resolution.SupportsParallelToolCalls == false
                    ? $"模型 {resolution.ActualModel} 未声明支持 parallel_tool_calls，请关闭并行工具调用或改用支持该能力的模型。"
                    : $"strict-require 要求 parallel_tool_calls 能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持并行工具调用的模型。",
                400);
            return true;
        }
        return false;
    }

    private static bool TryBuildRawCapabilityFailure(GatewayRawRequest request, ModelResolutionResult resolution, JsonObject? requestBody, out GatewayRawResponse? error, IReadOnlySet<string>? suppliedParameterNames = null)
    {
        error = null;
        var strict = IsStrictParameterPolicy(request.Context);
        if (TryBuildStrictDroppedParameterRawFailure(request.Context, out var droppedError))
        {
            error = droppedError;
            return true;
        }

        if (TryBuildStrictParameterCapabilityRawFailure(request.Context, resolution, requestBody, out var parameterError, suppliedParameterNames))
        {
            error = parameterError;
            return true;
        }

        if (IsChatCompletionsEndpoint(request.EndpointPath) && requestBody is not null
            && UsesOpenAiProtocol(resolution) && IsSolWithResponsesOnlyTools(resolution.ActualModel) && RequestHasTools(requestBody))
        {
            error = GatewayRawResponse.Fail(SolChatToolErrorCode(resolution.ActualModel),
                "所选模型需要通过 Responses API 使用工具，请切换已配置的 Responses 线路。", 400);
            return true;
        }

        if (IsChatCompletionsEndpoint(request.EndpointPath)
            && requestBody is not null && HasIncompatibleGpt56ToolReasoning(requestBody, resolution))
        {
            error = GatewayRawResponse.Fail(
                "GPT56_TOOLS_REQUIRE_REASONING_NONE",
                $"模型 {resolution.ActualModel} 通过 Chat Completions 调用函数工具时 reasoning_effort 必须为 none；需要推理与工具并用时请改用 Responses API。",
                400);
            return true;
        }

        var hasMultipartImage = request.MultipartFiles?.Values.Any(f => f.MimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase)) == true
                                || request.MultipartFileRefs?.Values.Any(f => f.MimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase)) == true;
        if (RequestNeedsVision(request.ModelType, requestBody, hasMultipartImage)
            && CapabilityRejected(resolution.SupportsVision, strict))
        {
            error = GatewayRawResponse.Fail(
                resolution.SupportsVision == false ? "VISION_UNSUPPORTED" : "VISION_UNVERIFIED",
                resolution.SupportsVision == false
                    ? $"模型 {resolution.ActualModel} 未声明支持视觉输入（vision/image_input），请改用视觉模型或移除图片输入。"
                    : $"strict-require 要求视觉输入（vision/image_input）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持的视觉模型。",
                400);
            return true;
        }
        if (RequestNeedsImageGeneration(request.ModelType, requestBody, request.EndpointPath)
            && CapabilityRejected(resolution.SupportsImageGeneration, strict))
        {
            error = GatewayRawResponse.Fail(
                resolution.SupportsImageGeneration == false ? "IMAGE_GENERATION_UNSUPPORTED" : "IMAGE_GENERATION_UNVERIFIED",
                resolution.SupportsImageGeneration == false
                    ? $"模型 {resolution.ActualModel} 未声明支持图片生成（image_generation），请改用生图模型。"
                    : $"strict-require 要求图片生成（image_generation）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持的生图模型。",
                400);
            return true;
        }
        if (RequestNeedsStructuredOutput(requestBody)
            && CapabilityRejected(resolution.SupportsStructuredOutput, strict))
        {
            error = GatewayRawResponse.Fail(
                resolution.SupportsStructuredOutput == false ? "STRUCTURED_OUTPUT_UNSUPPORTED" : "STRUCTURED_OUTPUT_UNVERIFIED",
                resolution.SupportsStructuredOutput == false
                    ? $"模型 {resolution.ActualModel} 未声明支持结构化输出（json_schema/json_object），请改用支持结构化输出的模型或移除 response_format。"
                    : $"strict-require 要求结构化输出（json_schema/json_object）能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持结构化输出的模型。",
                400);
            return true;
        }
        if (RequestNeedsLogprobs(requestBody)
            && CapabilityRejected(resolution.SupportsLogprobs, strict))
        {
            error = GatewayRawResponse.Fail(
                resolution.SupportsLogprobs == false ? "LOGPROBS_UNSUPPORTED" : "LOGPROBS_UNVERIFIED",
                resolution.SupportsLogprobs == false
                    ? $"模型 {resolution.ActualModel} 未声明支持 logprobs/top_logprobs，请改用支持 token logprobs 的模型或移除相关参数。"
                    : $"strict-require 要求 logprobs/top_logprobs 能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持 token logprobs 的模型。",
                400);
            return true;
        }
        if (RequestNeedsParallelToolCalls(requestBody)
            && CapabilityRejected(resolution.SupportsParallelToolCalls, strict))
        {
            error = GatewayRawResponse.Fail(
                resolution.SupportsParallelToolCalls == false ? "PARALLEL_TOOL_CALLS_UNSUPPORTED" : "PARALLEL_TOOL_CALLS_UNVERIFIED",
                resolution.SupportsParallelToolCalls == false
                    ? $"模型 {resolution.ActualModel} 未声明支持 parallel_tool_calls，请关闭并行工具调用或改用支持该能力的模型。"
                    : $"strict-require 要求 parallel_tool_calls 能力，但模型 {resolution.ActualModel} 未确认支持；请配置模型能力或改用已确认支持并行工具调用的模型。",
                400);
            return true;
        }
        return false;
    }

    private static IReadOnlySet<string>? CaptureSuppliedParameterNames(GatewayRequestContext? context, JsonObject body)
        => IsStrictParameterPolicy(context)
            ? body.Select(p => p.Key).ToHashSet(StringComparer.OrdinalIgnoreCase)
            : null;

    private static bool IsStrictParameterPolicy(GatewayRequestContext? context)
        => string.Equals(context?.ParameterPolicy, "strict-require", StringComparison.OrdinalIgnoreCase);

    private static bool TryBuildStrictDroppedParameterFailure(GatewayRequestContext? context, out GatewayResponse? error)
    {
        error = null;
        if (!IsStrictParameterPolicy(context) || context?.DroppedParameters is not { Count: > 0 } dropped)
            return false;

        error = GatewayResponse.Fail(
            "DROPPED_PARAMETERS_UNSUPPORTED",
            $"strict-require 不允许入口适配器丢弃参数: {string.Join(", ", dropped)}",
            400);
        return true;
    }

    private static bool TryBuildStrictDroppedParameterRawFailure(GatewayRequestContext? context, out GatewayRawResponse? error)
    {
        error = null;
        if (!IsStrictParameterPolicy(context) || context?.DroppedParameters is not { Count: > 0 } dropped)
            return false;

        error = GatewayRawResponse.Fail(
            "DROPPED_PARAMETERS_UNSUPPORTED",
            $"strict-require 不允许入口适配器丢弃参数: {string.Join(", ", dropped)}",
            400);
        return true;
    }

    private static bool TryBuildStrictParameterCapabilityFailure(
        GatewayRequestContext? context,
        ModelResolutionResult resolution,
        JsonObject? requestBody,
        out GatewayResponse? error,
        IReadOnlySet<string>? suppliedParameterNames = null)
    {
        error = null;
        if (UnsupportedStrictProtocolParameter(context, resolution, requestBody) is { } unsupported)
        {
            error = GatewayResponse.Fail("PARAMETER_PROTOCOL_UNSUPPORTED",
                $"当前模型协议尚不能保留请求参数 {unsupported}，请调整参数或选择兼容协议", 400);
            return true;
        }
        if (!TryFindRejectedStrictParameter(context, resolution, requestBody, out var parameter, out var supported, suppliedParameterNames))
            return false;

        error = GatewayResponse.Fail(
            supported == false ? "PARAMETER_UNSUPPORTED" : "PARAMETER_UNVERIFIED",
            supported == false
                ? $"模型 {resolution.ActualModel} 未声明支持参数 {parameter}，请移除该参数或改用支持它的模型。"
                : $"strict-require 要求参数 {parameter}，但模型 {resolution.ActualModel} 未确认支持；请配置 parameter:{parameter} 能力或改用已确认支持的模型。",
            400);
        return true;
    }

    private static bool TryBuildStrictParameterCapabilityRawFailure(
        GatewayRequestContext? context,
        ModelResolutionResult resolution,
        JsonObject? requestBody,
        out GatewayRawResponse? error,
        IReadOnlySet<string>? suppliedParameterNames = null)
    {
        error = null;
        if (!TryFindRejectedStrictParameter(context, resolution, requestBody, out var parameter, out var supported, suppliedParameterNames))
            return false;

        error = GatewayRawResponse.Fail(
            supported == false ? "PARAMETER_UNSUPPORTED" : "PARAMETER_UNVERIFIED",
            supported == false
                ? $"模型 {resolution.ActualModel} 未声明支持参数 {parameter}，请移除该参数或改用支持它的模型。"
                : $"strict-require 要求参数 {parameter}，但模型 {resolution.ActualModel} 未确认支持；请配置 parameter:{parameter} 能力或改用已确认支持的模型。",
            400);
        return true;
    }

    private static string? UnsupportedStrictProtocolParameter(
        GatewayRequestContext? context, ModelResolutionResult resolution, JsonObject? body)
    {
        // 当前 Claude 适配器未转换这两个 OpenAI 推理字段；能力声明不能替代真实 wire 支持。
        if (!IsStrictParameterPolicy(context) || body == null
            || NormalizeAdapterKey(string.IsNullOrWhiteSpace(resolution.Protocol)
                ? resolution.PlatformType : resolution.Protocol) != "claude") return null;
        return new[] { "reasoning", "reasoning_effort" }.FirstOrDefault(key => IsRequestedJsonParameter(body, key));
    }

    private static bool TryFindRejectedStrictParameter(
        GatewayRequestContext? context,
        ModelResolutionResult resolution,
        JsonObject? requestBody,
        out string parameter,
        out bool? supported,
        IReadOnlySet<string>? suppliedParameterNames = null)
    {
        parameter = string.Empty;
        supported = null;
        if (requestBody is null)
            return false;

        var strict = IsStrictParameterPolicy(context);
        if (strict && UsesOpenAiProtocol(resolution) && requestBody["messages"] is JsonArray
            && IsAstra(resolution.ActualModel) && requestBody["temperature"] is { } requestedTemperature
            && (!double.TryParse(requestedTemperature.ToJsonString(), System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out var temperature) || temperature != 1))
        {
            parameter = "temperature";
            supported = false;
            return true;
        }
        if (UsesOpenAiProtocol(resolution) && requestBody["messages"] is JsonArray && IsSolWithResponsesOnlyTools(resolution.ActualModel))
        {
            var rejected = strict ? SolUnsupportedChatSamplingParameters.FirstOrDefault(key => IsRequestedJsonParameter(requestBody, key)) : null;
            if (rejected is not null || requestBody["reasoning_effort"] is JsonValue effort
                && effort.TryGetValue<string>(out var effortText) && string.Equals(effortText, "none", StringComparison.OrdinalIgnoreCase))
            {
                parameter = rejected ?? "reasoning_effort";
                supported = false;
                return true;
            }
        }
        if (strict && UsesOpenAiProtocol(resolution) && requestBody["messages"] is JsonArray
            && IsKnownOSeriesModel(resolution.ActualModel))
        {
            var rejected = UnsupportedOSeriesParameters(resolution.ActualModel)
                .FirstOrDefault(key => IsRequestedJsonParameter(requestBody, key));
            if (rejected is not null)
            {
                parameter = rejected;
                supported = false;
                return true;
            }
        }
        foreach (var key in StrictParameterCapabilityKeys.OrderBy(k => k, StringComparer.OrdinalIgnoreCase))
        {
            if (!IsRequestedJsonParameter(requestBody, key)) continue;
            parameter = key;
            supported = resolution.ParameterCapabilities is not null
                        && resolution.ParameterCapabilities.TryGetValue(key, out var value)
                ? value
                : null;
            // 未确认参数的严格检查针对调用方意图，不把网关自己补入的兼容默认值当作用户传参。
            // 明确声明不支持的参数仍然拒绝，不能借默认值绕过。
            if (supported is null && suppliedParameterNames is not null && !suppliedParameterNames.Contains(key))
                continue;
            if (CapabilityRejected(supported, strict)) return true;
        }

        return false;
    }

    private static bool CapabilityRejected(bool? supported, bool strict)
        => supported == false || (strict && supported != true);

    private static bool RequestNeedsVision(string modelType, JsonObject? requestBody, bool hasMultipartImage)
        => string.Equals(modelType, ModelTypes.Vision, StringComparison.OrdinalIgnoreCase)
           || hasMultipartImage
           || JsonContainsImageInput(requestBody);

    private static bool RequestNeedsImageGeneration(string modelType, JsonObject? requestBody, string? endpointPath)
        => string.Equals(modelType, ModelTypes.ImageGen, StringComparison.OrdinalIgnoreCase)
           || (endpointPath?.Contains("/images/generations", StringComparison.OrdinalIgnoreCase) == true)
           || (requestBody?.TryGetPropertyValue("response_format", out var responseFormat) == true
               && responseFormat?.ToString().Contains("image", StringComparison.OrdinalIgnoreCase) == true);

    private static bool RequestNeedsStructuredOutput(JsonObject? requestBody)
    {
        if (requestBody?.TryGetPropertyValue("response_format", out var responseFormat) != true
            || responseFormat is null)
        {
            return false;
        }

        if (responseFormat is JsonObject responseFormatObject)
        {
            if (responseFormatObject.ContainsKey("json_schema"))
            {
                return true;
            }

            var type = responseFormatObject.TryGetPropertyValue("type", out var typeNode)
                ? typeNode?.ToString()
                : null;
            return IsStructuredResponseFormatType(type);
        }

        return IsStructuredResponseFormatType(responseFormat.ToString());
    }

    private static bool IsStructuredResponseFormatType(string? type)
        => string.Equals(type, "json_schema", StringComparison.OrdinalIgnoreCase)
           || string.Equals(type, "json_object", StringComparison.OrdinalIgnoreCase);

    private static bool RequestNeedsLogprobs(JsonObject? requestBody)
        => IsRequestedJsonParameter(requestBody, "logprobs")
           || IsRequestedJsonParameter(requestBody, "top_logprobs");

    private static bool RequestNeedsParallelToolCalls(JsonObject? requestBody)
        => IsRequestedJsonParameter(requestBody, "parallel_tool_calls");

    private static bool IsRequestedJsonParameter(JsonObject? requestBody, string key)
    {
        if (requestBody?.TryGetPropertyValue(key, out var node) != true || node is null)
        {
            return false;
        }

        if (node is JsonValue value)
        {
            if (value.TryGetValue<bool>(out var boolValue)) return boolValue;
            if (value.TryGetValue<int>(out var intValue)) return intValue > 0;
            if (value.TryGetValue<long>(out var longValue)) return longValue > 0;
            if (value.TryGetValue<double>(out var doubleValue)) return doubleValue > 0;
            if (value.TryGetValue<string>(out var stringValue))
            {
                var normalized = stringValue.Trim();
                return normalized.Length > 0
                       && !string.Equals(normalized, "false", StringComparison.OrdinalIgnoreCase)
                       && normalized != "0";
            }
        }

        return true;
    }

    private static bool JsonContainsImageInput(JsonNode? node)
    {
        if (node is null) return false;
        if (node is JsonObject obj)
        {
            if (obj.TryGetPropertyValue("type", out var type)
                && type?.ToString().Contains("image", StringComparison.OrdinalIgnoreCase) == true)
            {
                return true;
            }
            foreach (var (key, value) in obj)
            {
                if (IsImageInputKey(key) && value is not null)
                {
                    return true;
                }
                if (JsonContainsImageInput(value)) return true;
            }
            return false;
        }
        if (node is JsonArray arr)
        {
            return arr.Any(JsonContainsImageInput);
        }
        return false;
    }

    private static bool IsImageInputKey(string key)
        => string.Equals(key, "image_url", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "image_urls", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "input_image", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "input_images", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "images", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "frame_images", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "inlineData", StringComparison.OrdinalIgnoreCase)
           || string.Equals(key, "fileData", StringComparison.OrdinalIgnoreCase);

    // 按「解析出的 wire 协议」选适配器，而非平台类型。pool-item 可覆盖 Protocol（混合/代理平台
    // 走不同 wire），此时必须按 resolution.Protocol 选 adapter，否则请求仍用旧平台适配器构造、只有
    // 日志显示 protocol-from-pool-item（Codex P2）。Protocol 默认回落 PlatformType，普通平台零差异；
    // Protocol 为空时退回 PlatformType 兜底。
    private IGatewayAdapter? GetAdapterForResolution(GatewayModelResolution resolution)
        => GetAdapter(string.IsNullOrWhiteSpace(resolution.Protocol) ? resolution.PlatformType : resolution.Protocol);

    // raw 路径用 ModelResolutionResult（与 send/stream 的 GatewayModelResolution 不同类型，两者都有
    // Protocol/PlatformType）。同样按解析 Protocol 选 adapter，Protocol 空回落 PlatformType。
    private IGatewayAdapter? GetAdapterForResolution(ModelResolutionResult resolution)
        => GetAdapter(string.IsNullOrWhiteSpace(resolution.Protocol) ? resolution.PlatformType : resolution.Protocol);

    private IGatewayAdapter? GetAdapter(string? platformType)
    {
        var adapterKey = NormalizeAdapterKey(platformType);
        if (string.IsNullOrWhiteSpace(adapterKey))
            return _adapters.GetValueOrDefault("openai"); // 默认 OpenAI

        if (_adapters.TryGetValue(adapterKey, out var adapter))
            return adapter;

        // OpenAI 兼容
        return _adapters.GetValueOrDefault("openai");
    }

    // 别名表本体在 PrdAgent.Core 的 GatewayProtocolAliases：计价那一侧也要按协议判用量口径，
    // 两边各认一张表就会出现「适配器认得、计价不认得」的半边（2026-09-17 的 claude-compatible）。
    internal static string? NormalizeAdapterKey(string? platformType)
        => GatewayProtocolAliases.NormalizeAdapterKey(platformType);

    private async Task<string?> StartLogAsync(
        GatewayRequest request,
        GatewayModelResolution resolution,
        string endpoint,
        JsonObject requestBody,
        DateTime startedAt,
        CancellationToken ct)
    {
        if (_logWriter == null) return null;

        try
        {
            var requestBodyForLog = RedactAppliedPromptPolicy(requestBody, request.Context);
            var requestJson = requestBodyForLog.ToJsonString();
            var redactedJson = LlmLogRedactor.RedactJson(requestJson);
            // 是否流式：SendAsync 置 stream=false，StreamAsync 置 stream=true，此处统一从请求体读
            bool? isStreaming = requestBody.TryGetPropertyValue("stream", out var streamNode)
                && streamNode is JsonValue streamVal && streamVal.TryGetValue<bool>(out var sb)
                ? sb : (bool?)null;

            return await _logWriter.StartAsync(
                new LlmLogStart(
                    RequestId: request.Context?.RequestId ?? Guid.NewGuid().ToString("N"),
                    Provider: resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                    Model: resolution.ActualModel,
                    LogicalModelId: resolution.LogicalModelId,
                    LogicalModelPublicId: resolution.LogicalModelPublicId,
                    OfferingId: resolution.OfferingId,
                    OfferingTargetKind: resolution.OfferingTargetKind,
                    ApiBase: new Uri(endpoint).GetLeftPart(UriPartial.Authority),
                    Path: new Uri(endpoint).AbsolutePath.TrimStart('/'),
                    HttpMethod: "POST",
                    RequestHeadersRedacted: new Dictionary<string, string>
                    {
                        ["content-type"] = "application/json"
                    },
                    RequestBodyRedacted: redactedJson,
                    RequestBodyHash: LlmLogRedactor.Sha256Hex(redactedJson),
                    QuestionText: request.Context?.QuestionText,
                    SystemPromptChars: request.Context?.SystemPromptChars,
                    SystemPromptHash: null,
                    SystemPromptText: string.IsNullOrWhiteSpace(request.Context?.PromptPolicyId) ? request.Context?.SystemPromptText : null,
                    MessageCount: null,
                    GroupId: request.Context?.GroupId,
                    SessionId: request.Context?.SessionId,
                    UserId: request.Context?.UserId,
                    TaskPermitId: request.Context?.TaskPermitId,
                    TaskLeaseRunId: request.Context?.TaskLeaseRunId,
                    TaskLeaseFence: request.Context?.TaskLeaseFence,
                    ExecutionOrigin: request.Context?.ExecutionOrigin,
                    TriggerCredentialId: request.Context?.TriggerCredentialId,
                    TriggerActorUserId: request.Context?.TriggerActorUserId,
                    SourceDeployment: request.Context?.SourceDeployment,
                    SourceTask: request.Context?.SourceTask,
                    ViewRole: request.Context?.ViewRole,
                    DocumentChars: request.Context?.DocumentChars,
                    DocumentHash: request.Context?.DocumentHash,
                    UserPromptChars: request.Context?.QuestionText?.Length,
                    StartedAt: startedAt,
                    RequestType: request.ModelType,
                    AppCallerCode: request.AppCallerCode,
                    PlatformId: resolution.ActualPlatformId,
                    PlatformName: resolution.ActualPlatformName,
                    Protocol: resolution.Protocol,
                    ResolutionReason: resolution.ResolutionReason,
                    ModelResolutionType: ParseResolutionType(resolution.ResolutionType),
                    ModelGroupId: resolution.ModelGroupId,
                    ModelGroupName: resolution.ModelGroupName,
                    IsExchange: resolution.IsExchange ? true : null,
                    ExchangeId: resolution.ExchangeId,
                    ExchangeName: resolution.ExchangeName,
                    ExchangeTransformerType: resolution.ExchangeTransformerType,
                    ProviderAttempts: BuildProviderAttempts(resolution, request.Context?.GatewayTransport ?? GatewayTransports.Http),
                    ImageReferences: request.Context?.ImageReferences,
                    IsFallback: resolution.IsFallback ? true : null,
                    FallbackReason: resolution.FallbackReason,
                    ExpectedModel: resolution.ExpectedModel,
                    IsHealthProbe: request.Context?.IsHealthProbe,
                    IsStreaming: isStreaming,
                    ParameterPolicy: request.Context?.ParameterPolicy,
                    DroppedParameters: request.Context?.DroppedParameters,
                    SourceSystem: request.Context?.SourceSystem,
                    IngressProtocol: request.Context?.IngressProtocol,
                    AppCallerTitle: request.Context?.AppCallerTitle,
                    ModelPolicy: request.Context?.ModelPolicy,
                    ModelPoolId: request.Context?.ModelPoolId,
                    RunId: request.Context?.RunId,
                    InputPricePerMillion: resolution.InputPricePerMillion,
                    OutputPricePerMillion: resolution.OutputPricePerMillion,
                    CachedInputPricePerMillion: resolution.CachedInputPricePerMillion,
                    CacheWritePricePerMillion: resolution.CacheWritePricePerMillion,
                    PricePerCall: resolution.PricePerCall,
                    PriceCurrency: resolution.PriceCurrency,
                    PriceSource: resolution.PriceSource,
                    PriceObservedAt: resolution.PriceObservedAt,
                    TenantId: request.Context?.TenantId,
                    TeamId: request.Context?.TeamId,
                    ServiceKeyId: request.Context?.ServiceKeyId,
                    ClientCode: request.Context?.ClientCode,
                    Environment: request.Context?.Environment,
                    ServiceKeyPrefix: request.Context?.ServiceKeyPrefix,
                    PromptPolicyId: request.Context?.PromptPolicyId,
                    PromptPolicyVersion: request.Context?.PromptPolicyVersion,
                    PromptPolicyHash: request.Context?.PromptPolicyHash,
                    Operation: GatewayOperations.Invoke,
                    LogicalRequestId: request.Context?.LogicalRequestId
                        ?? request.Context?.RequestId,
                    ProviderTaskId: request.Context?.ProviderTaskId,
                    // S2：默认进程内网关路径。若 serving 端处理来自 MAP 的跨进程请求，
                    // MAP 侧 HttpLlmGatewayClient 已把 Context.GatewayTransport 置为 "http" 过线，此处尊重之。
                    GatewayTransport: request.Context?.GatewayTransport ?? GatewayTransports.Http),
                ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[LlmGateway] 写入日志失败");
            return null;
        }
    }

    private Task FinishLogAsync(
        string? logId,
        HttpResponseMessage response,
        string responseBody,
        GatewayTokenUsage? tokenUsage,
        long durationMs,
        System.Text.Json.Nodes.JsonArray? toolCalls,
        string? finishReason,
        ModelResolutionResult resolution,
        string gatewayTransport,
        CancellationToken ct,
        List<LlmProviderAttempt>? providerAttempts = null)
    {
        if (_logWriter == null || logId == null) return Task.CompletedTask;

        try
        {
            var status = response.IsSuccessStatusCode ? "succeeded" : "failed";
            var answerText = responseBody.Length > 10000
                ? responseBody.Substring(0, 10000) + "...[truncated]"
                : responseBody;
            var cost = EstimateCost(resolution, tokenUsage, countCall: true);

            _logWriter.MarkDone(
                logId,
                new LlmLogDone(
                    StatusCode: (int)response.StatusCode,
                    ResponseHeaders: LlmCostEvidence.BuildSafeResponseHeaders(response, "application/json"),
                    InputTokens: tokenUsage?.InputTokens,
                    OutputTokens: tokenUsage?.OutputTokens,
                    CacheCreationInputTokens: tokenUsage?.CacheCreationInputTokens,
                    CacheReadInputTokens: tokenUsage?.CacheReadInputTokens,
                    TokenUsageSource: tokenUsage?.Source ?? "missing",
                    ImageSuccessCount: null,
                    AnswerText: answerText,
                    ServiceTier: LlmCostEvidence.ReadServiceTier(responseBody),
                    ThinkingText: null,
                    AssembledTextChars: responseBody.Length,
                    AssembledTextHash: LlmLogRedactor.Sha256Hex(responseBody),
                    Status: status,
                    EndedAt: DateTime.UtcNow,
                    DurationMs: durationMs,
                    ResponseToolCalls: toolCalls?.ToJsonString(),
                    ToolCallCount: toolCalls?.Count,
                    FinishReason: finishReason,
                    EstimatedInputCost: cost.Input,
                    EstimatedOutputCost: cost.Output,
                    EstimatedCacheReadCost: cost.CacheRead,
                    EstimatedCacheWriteCost: cost.CacheWrite,
                    EstimatedCallCost: cost.Call,
                    EstimatedCost: cost.Total,
                    EstimatedCostCurrency: cost.Currency,
                    EstimatedCostUsd: cost.Usd,
                    CostStatus: cost.Status,
                    CostUnpricedReason: cost.Reason,
                    ProviderAttempts: providerAttempts ?? CompleteProviderAttempts(
                        resolution,
                        requestTransport: gatewayTransport,
                        statusCode: (int)response.StatusCode,
                        durationMs: durationMs,
                        error: response.IsSuccessStatusCode ? null : TryExtractErrorMessage(responseBody) ?? $"HTTP {(int)response.StatusCode}"),
                    Provider: resolution.ActualPlatformName ?? resolution.ActualPlatformId ?? "unknown",
                    Model: resolution.ActualModel ?? "unknown",
                    ApiBase: resolution.ApiUrl,
                    Path: response.RequestMessage?.RequestUri?.AbsolutePath,
                    PlatformId: resolution.ActualPlatformId,
                    PlatformName: resolution.ActualPlatformName,
                    Protocol: resolution.Protocol,
                    ResolutionReason: resolution.ResolutionReason,
                    ModelResolutionType: ParseResolutionType(resolution.ResolutionType),
                    ModelGroupId: resolution.ModelGroupId,
                    ModelGroupName: resolution.ModelGroupName,
                    ReasoningTokens: tokenUsage?.ReasoningTokens,
                    CacheCreationCountedInsideInput: tokenUsage?.CacheCreationCountedInsideInput,
                    CostKind: GatewayCostKind.Resolve(
                        cost.Status,
                        providerReportedCost: null,
                        resolution.PriceSource,
                        resolution.ActualPlatformName ?? resolution.ActualPlatformId)));
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[LlmGateway] 完成日志失败");
        }

        return Task.CompletedTask;
    }

    /// <summary>
    /// 从非流式响应体提取完成原因：OpenAI choices[0].finish_reason / Claude stop_reason。无则 null。
    /// </summary>
    private static string? ExtractFinishReason(string responseBody)
    {
        try
        {
            if (System.Text.Json.Nodes.JsonNode.Parse(responseBody) is not System.Text.Json.Nodes.JsonObject root)
                return null;
            if (root["choices"] is System.Text.Json.Nodes.JsonArray choices && choices.Count > 0 &&
                choices[0] is System.Text.Json.Nodes.JsonObject c0 && c0["finish_reason"] is { } fr &&
                fr.GetValueKind() == System.Text.Json.JsonValueKind.String)
            {
                return fr.GetValue<string>();
            }
            if (root["stop_reason"] is { } sr && sr.GetValueKind() == System.Text.Json.JsonValueKind.String)
            {
                return sr.GetValue<string>();
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    /// <summary>
    /// 算这次调用花了多少钱。算法本身在 <see cref="GatewayCostCalculator"/>——
    /// 它是纯函数、有单测，这里只负责把解析结果和用量递进去。
    /// </summary>
    private static GatewayCostBreakdown EstimateCost(
        ModelResolutionResult? resolution,
        GatewayTokenUsage? tokenUsage,
        bool countCall)
        => GatewayCostCalculator.Calculate(resolution, tokenUsage, countCall);

    private Task FinishStreamLogAsync(
        string? logId,
        string assembledText,
        string assembledThinking,
        GatewayTokenUsage? tokenUsage,
        long durationMs,
        System.Text.Json.Nodes.JsonArray? toolCalls,
        string? finishReason,
        ModelResolutionResult? resolution,
        string gatewayTransport,
        CancellationToken ct,
        List<LlmProviderAttempt>? providerAttempts = null,
        Dictionary<string, string>? responseHeaders = null,
        string? serviceTier = null)
    {
        if (_logWriter == null || logId == null) return Task.CompletedTask;

        try
        {
            var cost = EstimateCost(resolution, tokenUsage, countCall: true);
            _logWriter.MarkDone(
                logId,
                new LlmLogDone(
                    StatusCode: 200,
                    ResponseHeaders: responseHeaders ?? new Dictionary<string, string>
                    {
                        ["content-type"] = "text/event-stream"
                    },
                    InputTokens: tokenUsage?.InputTokens,
                    OutputTokens: tokenUsage?.OutputTokens,
                    CacheCreationInputTokens: tokenUsage?.CacheCreationInputTokens,
                    CacheReadInputTokens: tokenUsage?.CacheReadInputTokens,
                    TokenUsageSource: tokenUsage?.Source ?? "missing",
                    ImageSuccessCount: null,
                    ServiceTier: serviceTier,
                    AnswerText: assembledText.Length > 5000 ? assembledText.Substring(0, 5000) + "..." : assembledText,
                    ThinkingText: string.IsNullOrEmpty(assembledThinking) ? null : assembledThinking,
                    AssembledTextChars: assembledText.Length,
                    AssembledTextHash: LlmLogRedactor.Sha256Hex(assembledText),
                    Status: "succeeded",
                    EndedAt: DateTime.UtcNow,
                    DurationMs: durationMs,
                    ResponseToolCalls: toolCalls?.ToJsonString(),
                    ToolCallCount: toolCalls?.Count,
                    FinishReason: finishReason,
                    EstimatedInputCost: cost.Input,
                    EstimatedOutputCost: cost.Output,
                    EstimatedCacheReadCost: cost.CacheRead,
                    EstimatedCacheWriteCost: cost.CacheWrite,
                    EstimatedCallCost: cost.Call,
                    EstimatedCost: cost.Total,
                    EstimatedCostCurrency: cost.Currency,
                    EstimatedCostUsd: cost.Usd,
                    CostStatus: cost.Status,
                    CostUnpricedReason: cost.Reason,
                    ProviderAttempts: providerAttempts ?? (resolution is null
                        ? null
                        : CompleteProviderAttempts(
                            resolution,
                            requestTransport: gatewayTransport,
                            statusCode: 200,
                            durationMs: durationMs,
                            error: null)),
                    Provider: resolution?.ActualPlatformName ?? resolution?.ActualPlatformId,
                    Model: resolution?.ActualModel,
                    ApiBase: resolution?.ApiUrl,
                    PlatformId: resolution?.ActualPlatformId,
                    PlatformName: resolution?.ActualPlatformName,
                    Protocol: resolution?.Protocol,
                    ResolutionReason: resolution?.ResolutionReason,
                    ModelResolutionType: resolution is null ? null : ParseResolutionType(resolution.ResolutionType),
                    ModelGroupId: resolution?.ModelGroupId,
                    ModelGroupName: resolution?.ModelGroupName,
                    ReasoningTokens: tokenUsage?.ReasoningTokens,
                    CacheCreationCountedInsideInput: tokenUsage?.CacheCreationCountedInsideInput,
                    CostKind: GatewayCostKind.Resolve(
                        cost.Status,
                        providerReportedCost: null,
                        resolution?.PriceSource,
                        resolution?.ActualPlatformName ?? resolution?.ActualPlatformId)));
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[LlmGateway] 完成流式日志失败");
        }

        return Task.CompletedTask;
    }

    /// <summary>
    /// 把一批 OpenAI 形状 tool_calls 流式增量按 index 合并进累加器：
    /// 首个 delta 带 id/name，后续 delta 只追加 function.arguments 片段。纯日志用途，best-effort 容错。
    /// </summary>
    private static void AccumulateToolCallDeltas(
        Dictionary<int, System.Text.Json.Nodes.JsonObject> accum,
        System.Text.Json.Nodes.JsonArray delta)
    {
        try
        {
            foreach (var item in delta)
            {
                if (item is not System.Text.Json.Nodes.JsonObject d) continue;
                var idx = (d["index"] as System.Text.Json.Nodes.JsonValue) is { } iv && iv.TryGetValue<int>(out var i)
                    ? i : accum.Count;

                if (!accum.TryGetValue(idx, out var existing))
                {
                    existing = new System.Text.Json.Nodes.JsonObject
                    {
                        ["index"] = idx,
                        ["type"] = "function",
                        ["function"] = new System.Text.Json.Nodes.JsonObject { ["name"] = "", ["arguments"] = "" }
                    };
                    accum[idx] = existing;
                }

                if (d["id"] is { } id && existing["id"] == null) existing["id"] = id.DeepClone();
                if (d["type"] is { } ty) existing["type"] = ty.DeepClone();

                if (d["function"] is System.Text.Json.Nodes.JsonObject fn &&
                    existing["function"] is System.Text.Json.Nodes.JsonObject ef)
                {
                    if (fn["name"] is { } nm)
                    {
                        var nmStr = nm.GetValueKind() == System.Text.Json.JsonValueKind.String ? nm.GetValue<string>() : null;
                        if (!string.IsNullOrEmpty(nmStr)) ef["name"] = nmStr;
                    }
                    if (fn["arguments"] is { } ar && ar.GetValueKind() == System.Text.Json.JsonValueKind.String)
                    {
                        var prev = ef["arguments"]?.GetValueKind() == System.Text.Json.JsonValueKind.String
                            ? ef["arguments"]!.GetValue<string>() : "";
                        ef["arguments"] = prev + ar.GetValue<string>();
                    }
                }
            }
        }
        catch
        {
            // 日志累积容错：解析异常不影响主流程
        }
    }

    /// <summary>累加器 → 按 index 排序的 OpenAI 形状 tool_calls 数组；空则 null。</summary>
    private static System.Text.Json.Nodes.JsonArray? BuildAccumulatedToolCalls(
        Dictionary<int, System.Text.Json.Nodes.JsonObject> accum)
    {
        if (accum.Count == 0) return null;
        var arr = new System.Text.Json.Nodes.JsonArray();
        foreach (var kv in accum.OrderBy(k => k.Key))
        {
            arr.Add(kv.Value.DeepClone());
        }
        return arr;
    }

    private static bool IsVolcengineVideoSubmit(GatewayRawRequest request, IExchangeTransformer? transformer)
        => transformer is VolcengineVideoTransformer && request.ModelType == ModelTypes.VideoGen
            && ResolveRawOperation(request) == GatewayOperations.Submit;

    // 换线时请求体可沿用首选型号。只读最终转换结果，不能改写用于轮询和计价的路由。
    private static string? ReadVideoSubmitModel(GatewayRawRequest request, IExchangeTransformer transformer, JsonObject body)
        => IsVolcengineVideoSubmit(request, transformer) && body["model"] is JsonValue value
           && value.TryGetValue<string>(out var model) && !string.IsNullOrWhiteSpace(model) ? model : null;

    private static bool TracksRawRoute(GatewayRawRequest request, ModelResolutionResult resolution,
        List<LlmProviderAttempt> attempts) =>
        request.ModelType == ModelTypes.Asr ||
        IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType) ||
        (request.ModelType == ModelTypes.VideoGen && ResolveRawOperation(request) == GatewayOperations.Submit) ||
        attempts.Any(a => a.RawRoute.HasValue);

    internal static void CompleteRawAdmissionRejection(GatewayRawRequest request, ModelResolutionResult resolution,
        List<LlmProviderAttempt> attempts, string message)
    {
        // 首次限流发生在构建请求前。没有发送证据，不能把候选型号和线路快照当成已使用的上游。
        if (TracksRawRoute(request, resolution, attempts))
        {
            var attempt = attempts[^1];
            attempt.Model = string.Empty;
            RecordRawRoute(attempt, resolution, null);
        }
        CompleteLastSendAttempt(attempts, 429, 0, message);
    }

    private static void RecordRawRoute(LlmProviderAttempt attempt, ModelResolutionResult resolution, Uri? target)
    {
        attempt.RawRoute = (target?.GetComponents(UriComponents.SchemeAndServer, UriFormat.UriEscaped) ?? string.Empty,
            resolution.OfferingTargetKind, resolution.IsExchange, resolution.ExchangeId,
            resolution.ExchangeName, resolution.ExchangeTransformerType);
    }

    private void RecordRawIdentity(GatewayRawRequest request, ModelResolutionResult resolution,
        HttpRequestMessage wire, List<LlmProviderAttempt> attempts)
    {
        var attempt = attempts[^1];
        // 继续记录跨协议的备用线路，即使它没有转换器或未绑定 Offering。
        if (wire.RequestUri is { IsAbsoluteUri: true } target &&
            TracksRawRoute(request, resolution, attempts))
            RecordRawRoute(attempt, resolution, target);
        if (IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType))
        {
            attempt.Model = FalImageLayeringProtocol.SentModel(wire.RequestUri);
            return;
        }
        if (IsSpeechRawRequest(request) && resolution.IsExchange &&
            _transformerRegistry.Get(resolution.ExchangeTransformerType) is DoubaoTtsTransformer)
        {
            attempt.SpeechOfferingId = resolution.OfferingId;
            DoubaoTtsTransformer.RecordIdentity(wire, resolution.ExchangeTransformerConfig, attempt);
        }
        else if (request.ModelType == ModelTypes.Asr && resolution.IsExchange && wire.Content is not null &&
                 _transformerRegistry.Get(resolution.ExchangeTransformerType) is DoubaoAsrTransformer)
        {
            // 只取提交体的固定型号。资源、价格和选路仍使用各自的原始依据。
            attempt.Model = DoubaoAsrTransformer.ModelName;
        }
    }

    private async Task<string?> StartRawLogAsync(
        GatewayRawRequest request,
        GatewayModelResolution resolution,
        string endpoint,
        string requestBodyForLog,
        DateTime startedAt,
        CancellationToken ct,
        LlmProviderAttempt? sent = null)
    {
        if (_logWriter == null) return null;

        try
        {
            var isSpeech = IsSpeechRawRequest(request);
            var attempts = BuildProviderAttempts(resolution, request.Context?.GatewayTransport ?? GatewayTransports.Http);
            // 开始快照与后续会被更新的发送记录保持独立。
            if (sent is not null) attempts[^1].Model = sent.Model;
            if (sent?.SpeechBillingResourceId is not null)
            {
                attempts[^1].SpeechBillingResourceId = sent.SpeechBillingResourceId;
                attempts[^1].SpeechOfferingId = sent.SpeechOfferingId;
            }
            if (isSpeech) requestBodyForLog = RedactSpeechRequestForLog(requestBodyForLog);
            var redactedBody = request.IsMultipart
                ? requestBodyForLog
                : LlmLogRedactor.RedactJson(requestBodyForLog);

            return await _logWriter.StartAsync(
                new LlmLogStart(
                    RequestId: request.Context?.RequestId ?? Guid.NewGuid().ToString("N"),
                    Provider: resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                    Model: attempts[^1].Model ?? resolution.ActualModel,
                    LogicalModelId: resolution.LogicalModelId,
                    LogicalModelPublicId: resolution.LogicalModelPublicId,
                    OfferingId: resolution.OfferingId,
                    OfferingTargetKind: resolution.OfferingTargetKind,
                    ApiBase: new Uri(endpoint).GetLeftPart(UriPartial.Authority),
                    Path: new Uri(endpoint).AbsolutePath.TrimStart('/'),
                    HttpMethod: request.HttpMethod,
                    RequestHeadersRedacted: new Dictionary<string, string>
                    {
                        ["content-type"] = request.IsMultipart ? "multipart/form-data" : "application/json"
                    },
                    RequestBodyRedacted: redactedBody,
                    RequestBodyHash: LlmLogRedactor.Sha256Hex(redactedBody),
                    QuestionText: isSpeech ? null : request.Context?.QuestionText,
                    SystemPromptChars: request.Context?.SystemPromptChars,
                    SystemPromptHash: null,
                    SystemPromptText: isSpeech ? null : request.Context?.SystemPromptText,
                    MessageCount: null,
                    GroupId: request.Context?.GroupId,
                    SessionId: request.Context?.SessionId,
                    UserId: request.Context?.UserId,
                    TaskPermitId: request.Context?.TaskPermitId,
                    TaskLeaseRunId: request.Context?.TaskLeaseRunId,
                    TaskLeaseFence: request.Context?.TaskLeaseFence,
                    ExecutionOrigin: request.Context?.ExecutionOrigin,
                    TriggerCredentialId: request.Context?.TriggerCredentialId,
                    TriggerActorUserId: request.Context?.TriggerActorUserId,
                    SourceDeployment: request.Context?.SourceDeployment,
                    SourceTask: request.Context?.SourceTask,
                    ViewRole: request.Context?.ViewRole,
                    DocumentChars: request.Context?.DocumentChars,
                    DocumentHash: request.Context?.DocumentHash,
                    UserPromptChars: request.Context?.QuestionText?.Length,
                    StartedAt: startedAt,
                    RequestType: request.ModelType,
                    AppCallerCode: request.AppCallerCode,
                    PlatformId: resolution.ActualPlatformId,
                    PlatformName: resolution.ActualPlatformName,
                    Protocol: resolution.Protocol,
                    ResolutionReason: resolution.ResolutionReason,
                    ModelResolutionType: ParseResolutionType(resolution.ResolutionType),
                    ModelGroupId: resolution.ModelGroupId,
                    ModelGroupName: resolution.ModelGroupName,
                    IsExchange: resolution.IsExchange ? true : null,
                    ExchangeId: resolution.ExchangeId,
                    ExchangeName: resolution.ExchangeName,
                    ExchangeTransformerType: resolution.ExchangeTransformerType,
                    ProviderAttempts: attempts,
                    ImageReferences: request.Context?.ImageReferences,
                    IsFallback: resolution.IsFallback ? true : null,
                    FallbackReason: resolution.FallbackReason,
                    ExpectedModel: resolution.ExpectedModel,
                    IsHealthProbe: request.Context?.IsHealthProbe,
                    ParameterPolicy: request.Context?.ParameterPolicy,
                    DroppedParameters: request.Context?.DroppedParameters,
                    SourceSystem: request.Context?.SourceSystem,
                    IngressProtocol: request.Context?.IngressProtocol,
                    AppCallerTitle: request.Context?.AppCallerTitle,
                    ModelPolicy: request.Context?.ModelPolicy,
                    ModelPoolId: request.Context?.ModelPoolId,
                    RunId: request.Context?.RunId,
                    InputPricePerMillion: resolution.InputPricePerMillion,
                    OutputPricePerMillion: resolution.OutputPricePerMillion,
                    CachedInputPricePerMillion: resolution.CachedInputPricePerMillion,
                    CacheWritePricePerMillion: resolution.CacheWritePricePerMillion,
                    PricePerCall: resolution.PricePerCall,
                    PriceCurrency: resolution.PriceCurrency,
                    PriceSource: resolution.PriceSource,
                    PriceObservedAt: resolution.PriceObservedAt,
                    TenantId: request.Context?.TenantId,
                    TeamId: request.Context?.TeamId,
                    ServiceKeyId: request.Context?.ServiceKeyId,
                    ClientCode: request.Context?.ClientCode,
                    Environment: request.Context?.Environment,
                    ServiceKeyPrefix: request.Context?.ServiceKeyPrefix,
                    Operation: ResolveRawOperation(request, endpoint),
                    LogicalRequestId: request.Context?.LogicalRequestId
                        ?? request.Context?.RequestId,
                    ProviderTaskId: request.Context?.ProviderTaskId,
                    // S2：默认进程内网关 raw 路径（生图/视频等）。serving 端处理跨进程请求时，
                    // MAP 侧已把 Context.GatewayTransport 置为 "http"，此处尊重之。
                    GatewayTransport: request.Context?.GatewayTransport ?? GatewayTransports.Http),
                ct);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[LlmGateway] 写入 Raw 日志失败");
            return null;
        }
    }

    private static string RedactSpeechRequestForLog(string body)
    {
        try
        {
            var node = JsonNode.Parse(body);
            void Visit(JsonNode? current)
            {
                if (current is JsonObject obj)
                {
                    foreach (var (key, value) in obj.ToList())
                    {
                        if (key is "input" or "text" or "ssml" or "instructions" or "context_text" or "context_texts")
                        {
                            var text = value?.ToJsonString() ?? "null";
                            obj[key] = $"[speech text omitted; chars={text.Length}; sha256={LlmLogRedactor.Sha256Hex(text)}]";
                        }
                        else Visit(value);
                    }
                }
                else if (current is JsonArray arr)
                    foreach (var item in arr) Visit(item);
            }
            Visit(node);
            return node?.ToJsonString() ?? "[speech request omitted]";
        }
        catch (JsonException)
        {
            return $"[unparseable speech request omitted; chars={body.Length}; sha256={LlmLogRedactor.Sha256Hex(body)}]";
        }
    }

    private static JsonObject RedactAppliedPromptPolicy(JsonObject requestBody, GatewayRequestContext? context)
    {
        if (string.IsNullOrWhiteSpace(context?.PromptPolicyId)) return requestBody;
        var clone = requestBody.DeepClone().AsObject();
        var marker = $"[PROMPT_POLICY:{context.PromptPolicyId}:v{context.PromptPolicyVersion}:{context.PromptPolicyHash}]";
        if (clone["messages"] is JsonArray messages)
        {
            foreach (var node in messages)
            {
                if (node is JsonObject message
                    && string.Equals(message["role"]?.GetValue<string>(), "system", StringComparison.OrdinalIgnoreCase))
                    message["content"] = marker;
            }
        }
        if (clone.ContainsKey("system")) clone["system"] = marker;
        if (clone.ContainsKey("systemInstruction")) clone["systemInstruction"] = marker;
        return clone;
    }

    private static string ResolveRawOperation(GatewayRawRequest request, string? resolvedEndpoint = null)
    {
        string? declaredOperation = null;
        if (request.RequestBody?.TryGetPropertyValue("_gateway_operation", out var operationNode) == true
            && operationNode is JsonValue operationValue
            && operationValue.TryGetValue<string>(out var operation))
        {
            declaredOperation = operation;
        }

        return GatewayOperations.Resolve(
            request.ModelType,
            request.HttpMethod,
            resolvedEndpoint ?? request.EndpointPath,
            declaredOperation,
            request.Context?.IsHealthProbe);
    }

    private Task FinishRawLogAsync(
        string? logId,
        int statusCode,
        string responseBody,
        long durationMs,
        ModelResolutionResult resolution,
        GatewayRawRequest request,
        string gatewayTransport,
        CancellationToken ct,
        List<LlmProviderAttempt>? providerAttempts = null,
        Dictionary<string, string>? responseHeaders = null,
        string? failureCode = null)
    {
        if (_logWriter == null || logId == null) return Task.CompletedTask;

        try
        {
            var status = failureCode is null && statusCode >= 200 && statusCode < 300 ? "succeeded" : "failed";
            var rawUsage = RawGatewayUsageParser.Parse(responseBody);
            var responseForLog = rawUsage.OutputImages.Count > 0
                ? RawGatewayUsageParser.RedactImagePayloadsForLog(responseBody)
                : responseBody;
            var answerText = responseForLog.Length > 10000
                ? responseForLog.Substring(0, 10000) + "...[truncated]"
                : responseForLog;
            // 缓存那两截也要带上：不带的话计价只看到输入/输出两个数，
            // OpenAI 那边把命中缓存的部分含在 prompt_tokens 里、会按输入全价多收，
            // Anthropic 那边分开报、那两截直接不进账。两种都让 EstimatedCostUsd 失真。
            var tokenUsage = rawUsage.InputTokens is not null
                || rawUsage.OutputTokens is not null
                || rawUsage.ReasoningTokens is not null
                || rawUsage.CacheReadInputTokens is not null
                || rawUsage.CacheCreationInputTokens is not null
                ? new GatewayTokenUsage
                {
                    InputTokens = rawUsage.InputTokens,
                    OutputTokens = rawUsage.OutputTokens,
                    ReasoningTokens = rawUsage.ReasoningTokens,
                    CacheReadInputTokens = rawUsage.CacheReadInputTokens,
                    CacheCreationInputTokens = rawUsage.CacheCreationInputTokens,
                    CacheCreationCountedInsideInput = rawUsage.CacheCreationCountedInsideInput,
                    Source = "response_body"
                }
                : null;
            var operation = ResolveRawOperation(request);
            var layering = IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType);
            // 分层的型号只由实际命中的端点确定，视频请求体中的显式型号则保留在未发出的尝试中。
            if (layering && providerAttempts is not null)
                foreach (var unsent in providerAttempts)
                    if (unsent.Stage == "send" && unsent.ReachedProvider == false)
                        unsent.Model = string.Empty;
            var sent = LlmProviderAttempt.LastRoutedSend(providerAttempts);
            var tracked = providerAttempts?.Any(a => a.RawRoute.HasValue) == true;
            var logModel = tracked ? sent?.Model ?? string.Empty : layering ? string.Empty : resolution.ActualModel;
            var cost = EstimateCost(
                resolution,
                tokenUsage,
                countCall: failureCode is null && statusCode >= 200
                    && statusCode < 300
                    && GatewayOperations.CountsPricePerCall(operation));

            if (request.ModelType == ModelTypes.Asr && resolution.IsExchange &&
                _transformerRegistry.Get(resolution.ExchangeTransformerType) is DoubaoAsrTransformer or DoubaoStreamAsrTransformer &&
                providerAttempts?.LastOrDefault(a => a.Stage == "send") is { ReachedProvider: true } submitted)
            {
                // query 只查询已提交的任务，没有 model_name。不能把轮询、候选或上次重试的别名当作最终型号。
                logModel = submitted.Model;
                foreach (var attempt in providerAttempts)
                    if (attempt.Order > submitted.Order && attempt.Stage is "poll" or "poll-timeout")
                        attempt.Model = submitted.Model;
            }

            _logWriter.MarkDone(
                logId,
                new LlmLogDone(
                    StatusCode: statusCode,
                    ResponseHeaders: responseHeaders ?? new Dictionary<string, string>
                    {
                        ["content-type"] = "application/json"
                    },
                    InputTokens: rawUsage.InputTokens,
                    OutputTokens: rawUsage.OutputTokens,
                    CacheCreationInputTokens: rawUsage.CacheCreationInputTokens,
                    CacheReadInputTokens: rawUsage.CacheReadInputTokens,
                    TokenUsageSource: tokenUsage?.Source ?? "missing",
                    ImageSuccessCount: rawUsage.ImageSuccessCount,
                    AnswerText: answerText,
                    ServiceTier: LlmCostEvidence.ReadServiceTier(responseBody),
                    ThinkingText: null,
                    AssembledTextChars: responseBody.Length,
                    AssembledTextHash: LlmLogRedactor.Sha256Hex(responseBody),
                    Status: status,
                    EndedAt: DateTime.UtcNow,
                    DurationMs: durationMs,
                    FinishReason: failureCode ?? rawUsage.FinishReason,
                    EstimatedInputCost: cost.Input,
                    EstimatedOutputCost: cost.Output,
                    EstimatedCacheReadCost: cost.CacheRead,
                    EstimatedCacheWriteCost: cost.CacheWrite,
                    EstimatedCallCost: cost.Call,
                    EstimatedCost: cost.Total,
                    EstimatedCostCurrency: cost.Currency,
                    EstimatedCostUsd: cost.Usd,
                    CostStatus: cost.Status,
                    CostUnpricedReason: cost.Reason,
                    ProviderAttempts: providerAttempts ?? CompleteProviderAttempts(
                        resolution,
                        requestTransport: gatewayTransport,
                        statusCode: statusCode,
                        durationMs: durationMs,
                        error: statusCode >= 200 && statusCode < 300 ? null : TryExtractErrorMessage(responseBody) ?? $"HTTP {statusCode}"),
                    Provider: tracked ? sent?.Provider : resolution.ActualPlatformName ?? resolution.ActualPlatformId,
                    Model: providerAttempts?.LastOrDefault() is { SpeechBillingResourceId: not null } speech
                        ? speech.Model : logModel,
                    ApiBase: tracked ? sent?.RawRoute?.Origin : resolution.ApiUrl,
                    PlatformId: tracked ? sent?.PlatformId : resolution.ActualPlatformId,
                    PlatformName: tracked ? sent?.PlatformName : resolution.ActualPlatformName,
                    Protocol: tracked ? sent?.Protocol : resolution.Protocol,
                    ResolutionReason: resolution.ResolutionReason,
                    ModelResolutionType: ParseResolutionType(resolution.ResolutionType),
                    ModelGroupId: resolution.ModelGroupId,
                    ModelGroupName: resolution.ModelGroupName,
                    ProviderTaskId: providerAttempts?.LastOrDefault(a => !string.IsNullOrWhiteSpace(a.ProviderTaskId))?.ProviderTaskId ?? request.Context?.ProviderTaskId,
                    ProviderReportedCost: rawUsage.ProviderReportedCost,
                    ProviderCostCurrency: rawUsage.ProviderCostCurrency,
                    OutputImagePayloads: rawUsage.OutputImages
                        .Select(image => new LlmLogImagePayload(image.Base64Data, image.SourceUrl, image.MimeType))
                        .ToList(),
                    ReasoningTokens: rawUsage.ReasoningTokens,
                    CacheCreationCountedInsideInput: rawUsage.CacheCreationCountedInsideInput,
                    CostKind: GatewayCostKind.Resolve(
                        cost.Status,
                        rawUsage.ProviderReportedCost,
                        resolution.PriceSource,
                        resolution.ActualPlatformName ?? resolution.ActualPlatformId)));
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[LlmGateway] 完成 Raw 日志失败");
        }

        return Task.CompletedTask;
    }

    private static string? TryExtractErrorMessage(string responseBody)
    {
        try
        {
            using var doc = JsonDocument.Parse(responseBody);
            if (doc.RootElement.TryGetProperty("error", out var error))
            {
                if (error.TryGetProperty("message", out var msg))
                    return msg.GetString();
            }
        }
        catch
        {
            // ignore
        }
        return null;
    }

    private static ModelResolutionType? ParseResolutionType(string? resolutionType)
    {
        return ModelResolutionTypeMapper.Parse(resolutionType);
    }

    private static bool IsLayering(bool isExchange, string? transformer) =>
        isExchange && string.Equals(transformer, FalImageLayeringProtocol.TransformerType, StringComparison.OrdinalIgnoreCase);

    private static List<LlmProviderAttempt> BuildProviderAttempts(ModelResolutionResult resolution, string transport)
    {
        var attempts = new List<LlmProviderAttempt>();
        if (resolution.OriginalModels is { Count: > 0 })
        {
            foreach (var model in resolution.OriginalModels)
            {
                attempts.Add(new LlmProviderAttempt
                {
                    Order = attempts.Count + 1,
                    Stage = "candidate",
                    Provider = resolution.OriginalPoolName,
                    PlatformId = model.PlatformId,
                    Model = model.ModelId,
                    ModelGroupId = resolution.OriginalPoolId,
                    ModelGroupName = resolution.OriginalPoolName,
                    Transport = transport,
                    Status = model.IsAvailable ? "candidate" : "skipped",
                    Reason = model.IsAvailable
                        ? $"health={model.HealthStatus}"
                        : $"unavailable health={model.HealthStatus} failures={model.ConsecutiveFailures}",
                });
            }
        }

        attempts.Add(new LlmProviderAttempt
        {
            Order = attempts.Count + 1,
            Stage = "send",
            Provider = resolution.ActualPlatformName ?? resolution.ActualPlatformId,
            PlatformId = resolution.ActualPlatformId,
            PlatformName = resolution.ActualPlatformName,
            Model = resolution.ActualModel,
            ModelGroupId = resolution.ModelGroupId,
            ModelGroupName = resolution.ModelGroupName,
            Protocol = resolution.Protocol,
            Transport = transport,
            ReachedProvider = false,
            Status = "sent",
            Reason = resolution.IsFallback ? resolution.FallbackReason : resolution.ResolutionReason,
        });
        // 构建或准入失败时尚无最终请求，不能把线路名写成型号。
        if (IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType)) attempts[^1].Model = string.Empty;

        return attempts;
    }

    private static List<LlmProviderAttempt> CompleteProviderAttempts(
        ModelResolutionResult resolution,
        string requestTransport,
        int statusCode,
        long durationMs,
        string? error)
    {
        var attempts = BuildProviderAttempts(resolution, requestTransport);
        MarkLastSendAttemptReachedProvider(attempts);
        CompleteLastSendAttempt(attempts, statusCode, durationMs, error);
        return attempts;
    }

    private static void AddProviderAttempt(
        List<LlmProviderAttempt> attempts,
        ModelResolutionResult resolution,
        string stage,
        string transport,
        int statusCode,
        long durationMs,
        string? error,
        string? reason = null,
        string? statusOverride = null)
    {
        attempts.Add(new LlmProviderAttempt
        {
            AttemptId = stage == "poll" ? Guid.NewGuid().ToString("N") : null,
            Order = attempts.Count + 1,
            Stage = stage,
            Provider = resolution.ExchangeName
                       ?? resolution.ActualPlatformName
                       ?? resolution.ActualPlatformId,
            PlatformId = resolution.ActualPlatformId,
            PlatformName = resolution.ActualPlatformName,
            Model = resolution.ActualModel,
            ModelGroupId = resolution.ModelGroupId,
            ModelGroupName = resolution.ModelGroupName,
            Protocol = resolution.Protocol,
            Transport = transport,
            ReachedProvider = string.Equals(stage, "poll", StringComparison.OrdinalIgnoreCase),
            Status = statusOverride
                     ?? (statusCode >= 200 && statusCode < 300 && string.IsNullOrWhiteSpace(error)
                         ? "succeeded"
                         : "failed"),
            Reason = reason ?? error,
            StatusCode = statusCode,
            DurationMs = durationMs,
            Error = string.IsNullOrWhiteSpace(error) ? null : error,
            EndedAt = DateTime.UtcNow,
        });
    }

    private static void AddPendingProviderAttempt(
        List<LlmProviderAttempt> attempts,
        ModelResolutionResult resolution,
        string transport,
        string? reason)
    {
        MarkRecoveryToNextCandidate(attempts);
        attempts.Add(new LlmProviderAttempt
        {
            Order = attempts.Count + 1,
            Stage = "send",
            Provider = resolution.ActualPlatformName ?? resolution.ActualPlatformId,
            PlatformId = resolution.ActualPlatformId,
            PlatformName = resolution.ActualPlatformName,
            Model = resolution.ActualModel,
            ModelGroupId = resolution.ModelGroupId,
            ModelGroupName = resolution.ModelGroupName,
            Protocol = resolution.Protocol,
            Transport = transport,
            ReachedProvider = false,
            Status = "sent",
            Reason = reason,
        });
        if (IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType)) attempts[^1].Model = string.Empty;
    }

    private static List<LlmProviderAttempt> BuildProviderAttempts(GatewayModelResolution resolution, string transport)
    {
        var attempts = new List<LlmProviderAttempt>();
        if (resolution.OriginalModels is { Count: > 0 })
        {
            foreach (var model in resolution.OriginalModels)
            {
                attempts.Add(new LlmProviderAttempt
                {
                    Order = attempts.Count + 1,
                    Stage = "candidate",
                    Provider = resolution.OriginalPoolName,
                    PlatformId = model.PlatformId,
                    Model = model.ModelId,
                    ModelGroupId = resolution.OriginalPoolId,
                    ModelGroupName = resolution.OriginalPoolName,
                    Transport = transport,
                    Status = model.IsAvailable ? "candidate" : "skipped",
                    Reason = model.IsAvailable
                        ? $"health={model.HealthStatus}"
                        : $"unavailable health={model.HealthStatus} failures={model.ConsecutiveFailures}",
                });
            }
        }

        attempts.Add(new LlmProviderAttempt
        {
            Order = attempts.Count + 1,
            Stage = "send",
            Provider = resolution.ActualPlatformName ?? resolution.ActualPlatformId,
            PlatformId = resolution.ActualPlatformId,
            PlatformName = resolution.ActualPlatformName,
            Model = resolution.ActualModel,
            ModelGroupId = resolution.ModelGroupId,
            ModelGroupName = resolution.ModelGroupName,
            Protocol = resolution.Protocol,
            Transport = transport,
            ReachedProvider = false,
            Status = "sent",
            Reason = resolution.IsFallback ? resolution.FallbackReason : resolution.ResolutionReason,
        });
        if (IsLayering(resolution.IsExchange, resolution.ExchangeTransformerType)) attempts[^1].Model = string.Empty;

        return attempts;
    }

    private static void CompleteLastSendAttempt(
        List<LlmProviderAttempt> attempts,
        int statusCode,
        long durationMs,
        string? error,
        bool forceFailure = false)
    {
        var attempt = attempts.LastOrDefault(x => string.Equals(x.Stage, "send", StringComparison.OrdinalIgnoreCase))
                      ?? attempts.LastOrDefault();
        if (attempt is null)
            return;

        attempt.StatusCode = statusCode;
        attempt.DurationMs = durationMs;
        attempt.EndedAt = DateTime.UtcNow;
        attempt.Error = string.IsNullOrWhiteSpace(error) ? null : error;
        attempt.Status = !forceFailure && statusCode >= 200 && statusCode < 300 ? "succeeded" : "failed";
        var outcome = attempt.ReachedProvider != true ? "not_sent"
            : statusCode is >= 200 and < 300 ? "succeeded"
            : IsAmbiguousProviderStatus(statusCode) ? "outcome_unknown" : "rejected";
        attempt.Reason = $"{outcome}; recovery=stop; {error ?? attempt.Reason}";
    }

    private static void CompletePendingSendAttempt(
        List<LlmProviderAttempt> attempts,
        int statusCode,
        long durationMs,
        string? error)
    {
        var attempt = attempts.LastOrDefault(x =>
            string.Equals(x.Stage, "send", StringComparison.OrdinalIgnoreCase)
            && x.EndedAt is null);
        if (attempt is null)
            return;

        attempt.StatusCode = statusCode;
        attempt.DurationMs = durationMs;
        attempt.EndedAt = DateTime.UtcNow;
        attempt.Error = string.IsNullOrWhiteSpace(error) ? null : error;
        attempt.Status = statusCode >= 200 && statusCode < 300 ? "succeeded" : "failed";
        if (!string.IsNullOrWhiteSpace(error))
            attempt.Reason = error;
    }

    private static void CaptureRawAttemptEvidence(LlmProviderAttempt? attempt, string body,
        Dictionary<string, string> headers, string? providerTaskId, bool video)
    {
        if (attempt is null || attempt.ReachedProvider != true) return;
        attempt.AttemptId ??= Guid.NewGuid().ToString("N");
        attempt.ProviderRequestId = LlmCostEvidence.ResolveProviderRequestId(headers);
        var usage = RawGatewayUsageParser.Parse(body);
        attempt.InputTokens = usage.InputTokens;
        attempt.OutputTokens = usage.OutputTokens;
        attempt.ProviderReportedCost = usage.ProviderReportedCost;
        attempt.ProviderCostCurrency = usage.ProviderCostCurrency;
        attempt.ProviderTaskId = providerTaskId;
        if (video && providerTaskId is null && attempt.StatusCode is >= 200 and < 300)
        {
            try
            {
                using var document = JsonDocument.Parse(body);
                if (document.RootElement.ValueKind == JsonValueKind.Object
                    && document.RootElement.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String)
                    attempt.ProviderTaskId = id.GetString();
            }
            catch (JsonException) { /* 无结构化作业证据就留空 */ }
        }
    }

    private static void MarkLastSendAttemptReachedProvider(List<LlmProviderAttempt> attempts, string? providerOfferingId = null)
    {
        var attempt = attempts.LastOrDefault(x => string.Equals(x.Stage, "send", StringComparison.OrdinalIgnoreCase));
        if (attempt is not null)
        {
            attempt.AttemptId ??= Guid.NewGuid().ToString("N");
            attempt.ReachedProvider = true;
            if (attempt.RawRoute.HasValue) attempt.ProviderOfferingId = providerOfferingId ?? string.Empty;
        }
    }

    #endregion

    #region CreateClient

    /// <inheritdoc />
    public ILLMClient CreateClient(
        string appCallerCode,
        string modelType,
        int maxTokens = 4096,
        double temperature = 0.2,
        bool includeThinking = false,
        string? expectedModel = null,
        string? pinnedPlatformId = null,
        string? pinnedModelId = null)
    {
        if (!TryValidateAppCaller(appCallerCode, modelType, out var error))
        {
            throw new InvalidOperationException($"{InvalidAppCallerErrorCode}: {error}");
        }

        return new GatewayLLMClient(
            gateway: this,
            appCallerCode: appCallerCode,
            modelType: modelType,
            platformId: null,
            platformName: null,
            enablePromptCache: true,
            maxTokens: maxTokens,
            temperature: temperature,
            includeThinking: includeThinking,
            contextAccessor: _contextAccessor,
            expectedModel: expectedModel,
            pinnedPlatformId: pinnedPlatformId,
            pinnedModelId: pinnedModelId);
    }

    internal static bool TryValidateAppCaller(string appCallerCode, string modelType, out string error)
    {
        var code = (appCallerCode ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(code))
        {
            error = "appCallerCode 不能为空";
            return false;
        }

        var type = (modelType ?? string.Empty).Trim();
        if (string.IsNullOrWhiteSpace(type))
        {
            error = "modelType 不能为空";
            return false;
        }

        if (code.Length > 200)
        {
            error = "appCallerCode 不能超过 200 个字符";
            return false;
        }

        var separatorIndex = code.IndexOf("::", StringComparison.Ordinal);
        if (separatorIndex <= 0
            || separatorIndex != code.LastIndexOf("::", StringComparison.Ordinal)
            || separatorIndex + 2 >= code.Length)
        {
            error = "appCallerCode 必须使用 {app-key}.{feature}::{model-type} 格式";
            return false;
        }

        var path = code[..separatorIndex];
        var declaredType = code[(separatorIndex + 2)..];
        var segments = path.Split('.', StringSplitOptions.None);
        if (segments.Length < 2
            || segments.Any(segment => !IsKebabCaseSegment(segment))
            || !IsKebabCaseSegment(declaredType))
        {
            error = "appCallerCode 各段必须使用小写字母、数字和连字符";
            return false;
        }

        if (!string.Equals(declaredType, type, StringComparison.OrdinalIgnoreCase))
        {
            error = $"appCallerCode 与 modelType 不匹配: {code} -> {type}";
            return false;
        }

        var def = AppCallerRegistrationService.FindByAppCode(code);
        if (def != null
            && (def.ModelTypes == null || !def.ModelTypes.Contains(type, StringComparer.OrdinalIgnoreCase)))
        {
            error = $"appCallerCode 与 modelType 不匹配: {code} -> {type}";
            return false;
        }

        error = string.Empty;
        return true;
    }

    private static bool IsKebabCaseSegment(string value)
    {
        if (string.IsNullOrWhiteSpace(value) || value[0] is < 'a' or > 'z')
            return false;

        return value.All(ch => ch is >= 'a' and <= 'z' or >= '0' and <= '9' or '-');
    }

    #endregion
}
