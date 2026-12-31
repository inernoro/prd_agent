using System.Text.RegularExpressions;

namespace PrdAgent.GatewayTransport;

/// <summary>
/// 公开模型目录分级、请求契约与版本回退的唯一策略源（console-api 与 serving 共用，杜绝双口径漂移）。
///
/// 两类公开模型定位：
/// - <see cref="BuiltinService"/>：系统内置标准服务（如 default-chat-curated / default-code / image-quality），
///   对外提供稳定服务标识，由网关管理员按需一键替换底层对照上游型号，调用方无感升级。
/// - <see cref="PinnedModel"/>：对外原始型号（尽量保留上游原名，如 gpt-6.3-astra / gpt-image-2.6-flare / doubao-seed-tts-3.0），
///   供视觉创作、文学创作等显性指定模型的业务调用。
/// </summary>
public static class GatewayModelCatalogPolicy
{
    public const string BuiltinService = "builtin_service";
    public const string PinnedModel = "pinned_model";

    public const string RecommendationsPath = "/v1/models/recommendations";
    public const string GwRecommendationsPath = "/gw/v1/models/recommendations";
    public const string RecommendationsApiVersion = "2026-12-30";

    public const string FallbackHeaderName = "X-Gateway-Model-Fallback";
    public const string FallbackHeaderAutoValue = "auto";
    public const string RequestedModelHeader = "X-Gateway-Requested-Model";
    public const string ActualModelHeader = "X-Gateway-Actual-Model";
    public const string FallbackAppliedHeader = "X-Gateway-Fallback";
    public const string FallbackReasonHeader = "X-Gateway-Fallback-Reason";

    private static readonly string[] BuiltinPrefixes =
    [
        "default-",
        "document-store-",
        "quickstart-",
        "web-hosting-",
        "tapd-",
        "gw-",
    ];

    private static readonly HashSet<string> BuiltinExactIds = new(StringComparer.OrdinalIgnoreCase)
    {
        "image-quality",
        "image-sunlight",
        "image-layering",
    };

    private static readonly HashSet<string> ReservedPublicIds = new(StringComparer.OrdinalIgnoreCase)
    {
        "recommendations",
    };

    /// <summary>判断是否与静态目录路由（如 /v1/models/recommendations）冲突的保留模型标识。</summary>
    public static bool IsReservedPublicId(string? publicId)
    {
        var trimmed = (publicId ?? string.Empty).Trim();
        return trimmed.Length > 0 && ReservedPublicIds.Contains(trimmed);
    }

    private static readonly Regex VersionRegex = new(
        @"(?<ver>(?:20[2-9][0-9]-[01][0-9]-[0-3][0-9]|20[2-9][0-9][01][0-9][0-3][0-9]|v?\d+(?:[.-]\d+){1,2}))",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    /// <summary>规范化显式分级字段；空或非法值返回 null。</summary>
    public static string? NormalizeTier(string? value)
    {
        var normalized = value?.Trim().ToLowerInvariant();
        return normalized switch
        {
            BuiltinService => BuiltinService,
            PinnedModel => PinnedModel,
            _ => null,
        };
    }

    /// <summary>
    /// 去掉可选供应商前缀（如 <c>openai/gpt-6.3-astra</c> → <c>gpt-6.3-astra</c>），
    /// 以便准确判断公开标识是否直接沿用原始上游型号名。
    /// </summary>
    public static string StripVendorPrefix(string? modelId)
    {
        var trimmed = (modelId ?? string.Empty).Trim();
        var slash = trimmed.IndexOf('/');
        return slash >= 0 && slash < trimmed.Length - 1
            ? trimmed[(slash + 1)..].Trim()
            : trimmed;
    }

    /// <summary>
    /// 判定逻辑模型属于「系统内置标准服务」还是「对外原始型号」。
    /// 优先级：管理员显式设置 &gt; 用途默认/stable 身份/内置前缀 &gt; 公开名与主上游原名不一致（别名） &gt; 原始型号。
    /// </summary>
    public static string ClassifyTier(
        string? explicitTier,
        string? publicId,
        string? identityKind,
        bool isDefaultForType,
        string? primaryUpstreamModelId)
    {
        if (NormalizeTier(explicitTier) is { } configured)
            return configured;

        if (isDefaultForType)
            return BuiltinService;

        if (string.Equals(identityKind?.Trim(), "stable", StringComparison.OrdinalIgnoreCase))
            return BuiltinService;

        var id = (publicId ?? string.Empty).Trim();
        if (id.Length > 0)
        {
            if (BuiltinExactIds.Contains(id))
                return BuiltinService;
            if (BuiltinPrefixes.Any(prefix => id.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)))
                return BuiltinService;
        }

        var upstream = (primaryUpstreamModelId ?? string.Empty).Trim();
        if (id.Length > 0 && upstream.Length > 0)
        {
            var idCore = StripVendorPrefix(id);
            var upstreamCore = StripVendorPrefix(upstream);
            if (!string.Equals(idCore, upstreamCore, StringComparison.OrdinalIgnoreCase))
                return BuiltinService;
        }

        return PinnedModel;
    }

    /// <summary>提取可读版本标签（如 6.3 / 2.6 / 3.0 / 2025-03-20）；内置服务或无版本串时返回 rolling/latest。</summary>
    public static string ExtractVersionTag(string? upstreamModelId, string? publicId, string classification)
    {
        var candidate = !string.IsNullOrWhiteSpace(upstreamModelId) ? upstreamModelId.Trim() : (publicId ?? string.Empty).Trim();
        if (candidate.Length > 0)
        {
            var match = VersionRegex.Match(candidate);
            if (match.Success)
                return match.Groups["ver"].Value;
        }
        return string.Equals(classification, BuiltinService, StringComparison.Ordinal) ? "rolling" : "latest";
    }

    /// <summary>计算对外生命周期状态。</summary>
    public static string ComputeLifecycle(bool enabled, bool hasUsableRoute, bool deprecated, bool isRecommended)
    {
        if (!enabled || !hasUsableRoute) return "unavailable";
        if (deprecated) return "deprecated";
        return isRecommended ? "recommended" : "active";
    }

    /// <summary>判断是否显式开启了安全同类型版本回退。</summary>
    public static bool IsAutoFallbackRequested(string? headerOrFlag)
        => string.Equals(headerOrFlag?.Trim(), FallbackHeaderAutoValue, StringComparison.OrdinalIgnoreCase)
           || string.Equals(headerOrFlag?.Trim(), "true", StringComparison.OrdinalIgnoreCase)
           || string.Equals(headerOrFlag?.Trim(), "1", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// 与 <c>AsrRequestContractPolicy.ShouldUseChatAudio</c> 对齐：判定物理 ASR 模型走 chat-audio JSON 还是 multipart 转写。
    /// </summary>
    public static bool ShouldUseAsrChatAudio(string? model, string? protocol, string? platformType)
    {
        if (string.IsNullOrWhiteSpace(model)) return false;
        var normalizedModel = model.Trim().ToLowerInvariant();
        if (normalizedModel.Contains("whisper", StringComparison.Ordinal)
            || normalizedModel.Contains("transcribe", StringComparison.Ordinal))
            return false;
        if (!normalizedModel.Contains("audio", StringComparison.Ordinal)
            && !normalizedModel.Contains("gemini", StringComparison.Ordinal))
            return false;
        static string? NormalizeToken(string? value)
        {
            var token = value?.Trim().ToLowerInvariant();
            return string.IsNullOrWhiteSpace(token) || token == "unknown" ? null : token;
        }
        var normalizedProtocol = NormalizeToken(protocol);
        if (normalizedProtocol is not null)
            return normalizedProtocol is "openai" or "openai-compatible" or "openrouter";
        var normalizedPlatform = NormalizeToken(platformType);
        return normalizedPlatform is not ("google" or "gemini" or "anthropic" or "claude" or "exchange");
    }

    /// <summary>
    /// 判断某个模型用途是否具备统一 wire 契约、允许在未命中原模型时执行同用途版本回退。
    /// <c>asr</c>（WebSocket / Exchange JSON / chat-audio / multipart）与 <c>video-gen</c>（火山转换器 / 物理 /videos）
    /// 经由 <c>/gw/v1/raw</c> 透传且网关不做跨协议报文改写，必须关闭自动版本回退以防选中健康模型却因报文格式不兼容调用失败。
    /// </summary>
    public static bool SupportsVersionFallbackForModelType(string? modelType)
        => (modelType ?? string.Empty).Trim().ToLowerInvariant() is not ("asr" or "video-gen");

    /// <summary>
    /// 按真实 serving 端点与模型用途生成严格请求契约，防止外部调用方调错路径或传错参数。
    /// 所列端点均严格对应 <c>GatewayHttpEndpoints.cs</c> 已挂载路由，且 <c>AllowedEndpoints</c> 内所有端点共享同一份请求 Schema。
    /// </summary>
    public static GatewayModelRequestContract BuildRequestContract(
        string? modelType,
        IReadOnlyCollection<string>? capabilities = null,
        string? primaryProtocol = null,
        string? primaryExchangeTransformerType = null,
        bool isOperationOnly = false,
        string? publicId = null,
        bool isDefaultForType = false,
        string? primaryTargetKind = null,
        string? primaryUpstreamModel = null,
        string? primaryPlatformType = null)
    {
        var type = (modelType ?? string.Empty).Trim().ToLowerInvariant();
        var caps = capabilities ?? Array.Empty<string>();
        var proto = (primaryProtocol ?? string.Empty).Trim().ToLowerInvariant();
        var transformer = (primaryExchangeTransformerType ?? string.Empty).Trim().ToLowerInvariant();
        var normalizedPublicId = (publicId ?? string.Empty).Trim();
        var isExchangeTarget = string.Equals(primaryTargetKind?.Trim(), "exchange", StringComparison.OrdinalIgnoreCase)
            || transformer.Length > 0;

        if (isOperationOnly
            || string.Equals(normalizedPublicId, "image-layering", StringComparison.OrdinalIgnoreCase)
            || caps.Any(c => string.Equals(c, "image_layering", StringComparison.OrdinalIgnoreCase)))
        {
            return new GatewayModelRequestContract(
                ModelType: type.Length > 0 ? type : "generation",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.image_url"],
                SupportedParameters: ["RequestBody.num_layers", "RequestBody.resolution", "RequestBody.seed"],
                ForbiddenParameters: ["messages", "prompt", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue);
        }

        return type switch
        {
            "chat" when proto is "claude" or "anthropic" or "claude-compatible" => new GatewayModelRequestContract(
                ModelType: "chat",
                PreferredEndpoint: "POST /v1/messages",
                AllowedEndpoints: ["POST /v1/messages"],
                Protocol: "claude-compatible",
                ContentType: "application/json",
                ResponseMode: "sync_json_or_sse",
                RequiredParameters: ["model", "max_tokens", "messages"],
                SupportedParameters: ["system", "temperature", "top_p", "stream", "tools", "tool_choice", "thinking"],
                ForbiddenParameters: ["prompt", "size", "voice", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            "chat" => new GatewayModelRequestContract(
                ModelType: "chat",
                PreferredEndpoint: "POST /v1/chat/completions",
                AllowedEndpoints: ["POST /v1/chat/completions", "POST /gw/v1/chat/completions"],
                Protocol: "openai-compatible",
                ContentType: "application/json",
                ResponseMode: "sync_json_or_sse",
                RequiredParameters: ["model", "messages"],
                SupportedParameters: ["temperature", "top_p", "max_tokens", "max_completion_tokens", "stream", "tools", "tool_choice", "response_format", "reasoning_effort"],
                ForbiddenParameters: ["prompt", "size", "voice", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // /v1/chat/completions 固定路由至 chat，/v1/messages 与 /v1/responses 仅区分 chat/vision；
            // code / intent / long-context 必须通过显式携带 ModelType 的原生入口调用，避免调用方按契约请求却命中 MODEL_NOT_FOUND。
            "code" or "intent" or "long-context" => new GatewayModelRequestContract(
                ModelType: type,
                PreferredEndpoint: "POST /gw/v1/invoke",
                AllowedEndpoints: ["POST /gw/v1/invoke", "POST /gw/v1/stream"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "sync_json_or_sse",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.messages"],
                SupportedParameters: ["RequestBody.temperature", "RequestBody.top_p", "RequestBody.max_tokens", "RequestBody.tools", "RequestBody.response_format"],
                ForbiddenParameters: ["prompt", "size", "voice", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 视觉模型统一发布 /v1/responses 单一请求 Schema，避免混入字段形状不同的兼容/原生端点。
            "vision" => new GatewayModelRequestContract(
                ModelType: "vision",
                PreferredEndpoint: "POST /v1/responses",
                AllowedEndpoints: ["POST /v1/responses"],
                Protocol: "openai-compatible",
                ContentType: "application/json",
                ResponseMode: "sync_json_or_sse",
                RequiredParameters: ["model", "input (with image_url content part)"],
                SupportedParameters: ["temperature", "max_output_tokens", "stream", "instructions"],
                ForbiddenParameters: ["prompt", "size", "voice", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 图片生成统一发布 /v1/images/generations 单一 JSON Schema；不混入字段形状不同的 /gw/v1/raw 或 multipart 编辑端点。
            "generation" => new GatewayModelRequestContract(
                ModelType: "generation",
                PreferredEndpoint: "POST /v1/images/generations",
                AllowedEndpoints: ["POST /v1/images/generations"],
                Protocol: "openai-compatible",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["model", "prompt"],
                SupportedParameters: ["size", "n", "quality", "response_format", "background", "output_format"],
                ForbiddenParameters: ["messages", "tools", "stream", "voice", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            "embedding" => new GatewayModelRequestContract(
                ModelType: "embedding",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.input"],
                SupportedParameters: ["RequestBody.dimensions", "RequestBody.encoding_format"],
                ForbiddenParameters: ["messages", "prompt", "stream", "tools", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // /gw/v1/raw 始终返回 PascalCase JSON 封装的 GatewayRawResponse，音频字节位于 Base64 编码的 BinaryContent 字段中；
            // OpenAI TTS 与豆包 TTS 转换器均强制要求传入 voice 音色参数。
            "tts" => new GatewayModelRequestContract(
                ModelType: "tts",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "json_base64_audio (GatewayRawResponse.BinaryContent)",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.input", "RequestBody.voice"],
                SupportedParameters: ["RequestBody.response_format", "RequestBody.speed", "RequestBody.emotion"],
                ForbiddenParameters: ["messages", "tools", "size", "audio_url", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // /gw/v1/asr/live 仅按调用方默认 ASR 路由（不支持按模型 ID 直选），且 doubao-asr-stream 为纯 WebSocket 协议。
            "asr" when transformer == "doubao-asr-stream" => isDefaultForType
                ? new GatewayModelRequestContract(
                    ModelType: "asr",
                    PreferredEndpoint: "GET /gw/v1/asr/live",
                    AllowedEndpoints: ["GET /gw/v1/asr/live"],
                    Protocol: "gw-websocket",
                    ContentType: "audio/pcm (websocket)",
                    ResponseMode: "websocket_stream",
                    RequiredParameters: ["X-Gateway-App-Caller", "start_text_frame ({type:'start', sampleRate:16000, channels:1, bitsPerSample:16})", "pcm_audio_frames"],
                    SupportedParameters: ["start_text_frame.sampleRate", "start_text_frame.channels", "start_text_frame.bitsPerSample"],
                    ForbiddenParameters: ["model", "ExpectedModel", "messages", "prompt", "tools", "size", "pinned_platform_id", "pinned_model_id"],
                    SupportsAutoFallback: false,
                    FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue)
                : new GatewayModelRequestContract(
                    ModelType: "asr",
                    PreferredEndpoint: "N/A (实时 WebSocket 入口 /gw/v1/asr/live 仅路由调用方默认 ASR，不支持按模型 ID 直选)",
                    AllowedEndpoints: [],
                    Protocol: "gw-websocket",
                    ContentType: "audio/pcm (websocket)",
                    ResponseMode: "websocket_stream",
                    RequiredParameters: ["需先将本模型设为该调用方默认 ASR，再经 GET /gw/v1/asr/live 接入"],
                    SupportedParameters: [],
                    ForbiddenParameters: ["model", "ExpectedModel", "messages", "prompt", "tools", "size", "pinned_platform_id", "pinned_model_id"],
                    SupportsAutoFallback: false,
                    FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 非实时 Exchange ASR（如豆包语音识别/转写转换器）接受 JSON audio_url/audio_data。
            // 因 ASR 各路线 wire 格式互不兼容且 /gw/v1/raw 不做跨协议改写，统一关闭自动版本回退。
            "asr" when isExchangeTarget => new GatewayModelRequestContract(
                ModelType: "asr",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native-exchange",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.audio_url | RequestBody.audio_data"],
                SupportedParameters: ["RequestBody.language", "RequestBody.format"],
                ForbiddenParameters: ["messages", "prompt", "tools", "size", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 物理音频对话模型（gpt-4o-audio / gemini audio）经 /gw/v1/raw 指定 /v1/chat/completions 发送 input_audio。
            "asr" when ShouldUseAsrChatAudio(primaryUpstreamModel, primaryProtocol, primaryPlatformType) => new GatewayModelRequestContract(
                ModelType: "asr",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native-chat-audio",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "EndpointPath ('/v1/chat/completions')", "RequestBody.messages (with input_audio content part)"],
                SupportedParameters: ["RequestBody.modalities", "RequestBody.temperature"],
                ForbiddenParameters: ["audio_url", "audio_data", "prompt", "tools", "size", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 物理转写模型（whisper / gpt-4o-transcribe）经 /gw/v1/raw 置 IsMultipart=true，指定 /v1/audio/transcriptions + MultipartFields/MultipartFiles（或 MultipartFileRefs）上传音频。
            "asr" => new GatewayModelRequestContract(
                ModelType: "asr",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native-multipart",
                ContentType: "application/json (GatewayRawRequest with IsMultipart=true, MultipartFields + MultipartFiles/MultipartFileRefs)",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "IsMultipart (true)", "EndpointPath ('/v1/audio/transcriptions')", "MultipartFields.model", "MultipartFiles | MultipartFileRefs (file field)"],
                SupportedParameters: ["MultipartFields.response_format", "MultipartFields.language", "MultipartFields.timestamp_granularities[]"],
                ForbiddenParameters: ["audio_url", "audio_data", "messages", "prompt", "tools", "size", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 火山方舟 Seedance Exchange 视频线路：提交与轮询均走 POST /gw/v1/raw，轮询通过 RequiredOfferingId（取提交响应 PascalCase 的 Resolution.OfferingId）
            // 与 HttpMethod='GET' 锁定原上游线路，并由 VolcengineVideoTransformer 按 _gateway_operation='status' + task_id 组装状态查询 URL。
            "video-gen" when isExchangeTarget && transformer == "volcengine-video" => new GatewayModelRequestContract(
                ModelType: "video-gen",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native-exchange",
                ContentType: "application/json",
                ResponseMode: "async_task (submit via POST /gw/v1/raw with HttpMethod='POST'; poll via POST /gw/v1/raw with HttpMethod='GET', RequiredOfferingId=submit.Resolution.OfferingId, RequestBody._gateway_operation='status', RequestBody.task_id)",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.prompt (submit) | HttpMethod ('GET' poll) + RequiredOfferingId (submit.Resolution.OfferingId) + RequestBody._gateway_operation='status' + RequestBody.task_id (poll)"],
                SupportedParameters: ["HttpMethod ('POST' submit / 'GET' status poll)", "RequiredOfferingId (lock polling to submit.Resolution.OfferingId)", "RequestBody.duration", "RequestBody.aspect_ratio", "RequestBody.ratio", "RequestBody.resolution", "RequestBody.frame_images", "RequestBody.generate_audio", "RequestBody.seed", "RequestBody._gateway_operation", "RequestBody.task_id"],
                ForbiddenParameters: ["messages", "tools", "stream", "voice", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 其他 Exchange 视频线路：Exchange 忽略调用方 EndpointPath，由 Exchange 基础地址与转换器决定目标路径；轮询仍须通过 RequiredOfferingId 锁定原线路。
            "video-gen" when isExchangeTarget => new GatewayModelRequestContract(
                ModelType: "video-gen",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native-exchange",
                ContentType: "application/json",
                ResponseMode: "async_task (submit via POST /gw/v1/raw using Exchange base URL; poll via POST /gw/v1/raw with RequiredOfferingId=submit.Resolution.OfferingId per Exchange protocol)",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody.prompt (submit) | RequiredOfferingId (submit.Resolution.OfferingId) (poll)"],
                SupportedParameters: ["HttpMethod ('POST' submit / 'GET' status poll)", "RequiredOfferingId (lock polling to submit.Resolution.OfferingId)", "RequestBody.duration", "RequestBody.aspect_ratio", "RequestBody.resolution", "RequestBody.frame_images", "RequestBody.generate_audio", "RequestBody.seed"],
                ForbiddenParameters: ["EndpointPath (ignored by Exchange target)", "messages", "tools", "stream", "voice", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            // 物理视频线路（如 OpenRouter）：与 OpenRouterVideoClient 一致，经 POST /gw/v1/raw 显式声明 EndpointPath='/videos' 提交，
            // 轮询时传 HttpMethod='GET'、RequiredOfferingId=submit.Resolution.OfferingId 与 EndpointPath='/videos/{jobId}'。
            "video-gen" => new GatewayModelRequestContract(
                ModelType: "video-gen",
                PreferredEndpoint: "POST /gw/v1/raw",
                AllowedEndpoints: ["POST /gw/v1/raw"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "async_task (submit via POST /gw/v1/raw with HttpMethod='POST', EndpointPath='/videos'; poll via POST /gw/v1/raw with HttpMethod='GET', RequiredOfferingId=submit.Resolution.OfferingId, EndpointPath='/videos/{jobId}')",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "EndpointPath ('/videos' submit) + RequestBody.prompt (submit) | HttpMethod ('GET' poll) + RequiredOfferingId (submit.Resolution.OfferingId) + EndpointPath ('/videos/{jobId}' poll)"],
                SupportedParameters: ["HttpMethod ('POST' submit / 'GET' status poll)", "EndpointPath ('/videos' submit / '/videos/{jobId}' poll)", "RequiredOfferingId (lock polling to submit.Resolution.OfferingId)", "RequestBody.duration", "RequestBody.aspect_ratio", "RequestBody.resolution", "RequestBody.frame_images", "RequestBody.generate_audio", "RequestBody.seed"],
                ForbiddenParameters: ["messages", "tools", "stream", "voice", "pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: false,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),

            _ => new GatewayModelRequestContract(
                ModelType: type.Length > 0 ? type : "chat",
                PreferredEndpoint: "POST /gw/v1/invoke",
                AllowedEndpoints: ["POST /gw/v1/invoke", "POST /gw/v1/raw"],
                Protocol: "gw-native",
                ContentType: "application/json",
                ResponseMode: "sync_json",
                RequiredParameters: ["AppCallerCode", "ModelType", "ExpectedModel", "RequestBody"],
                SupportedParameters: [],
                ForbiddenParameters: ["pinned_platform_id", "pinned_model_id"],
                SupportsAutoFallback: true,
                FallbackHeader: FallbackHeaderName + ": " + FallbackHeaderAutoValue),
        };
    }
}

/// <summary>对外公开模型的强类型调用契约（防止调用方用错路径或传错参数）。</summary>
public sealed record GatewayModelRequestContract(
    string ModelType,
    string PreferredEndpoint,
    IReadOnlyList<string> AllowedEndpoints,
    string Protocol,
    string ContentType,
    string ResponseMode,
    IReadOnlyList<string> RequiredParameters,
    IReadOnlyList<string> SupportedParameters,
    IReadOnlyList<string> ForbiddenParameters,
    bool SupportsAutoFallback,
    string FallbackHeader);
