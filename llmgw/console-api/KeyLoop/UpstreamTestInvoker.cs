using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.KeyLoop;

public sealed record AuthProbeOutcome(
    bool Connected,
    bool AuthPassed,
    int? HttpStatus,
    long ElapsedMs,
    string? FailureStage,
    string? FailureKind,
    string ShortText,
    string? Reason,
    string? Next,
    HashSet<string>? DiscoveredModelIds,
    bool ModelsListUnsupported,
    string RequestId,
    bool AuthOrderIndeterminate = false);

public sealed record ModelInvokeOutcome(
    bool Passed,
    int? HttpStatus,
    long? FirstTokenMs,
    long ElapsedMs,
    int? InputTokens,
    int? OutputTokens,
    decimal? CostUsd,
    string Text,
    string? FailureKind,
    string? Reason,
    string? Next,
    string RequestId);

public sealed record ResolvedInvokeTarget(
    string TenantId,
    string TargetType,
    string TargetId,
    string TargetName,
    string ProviderName,
    string? PlatformId,
    string Protocol,
    string BaseUrl,
    string? EndpointPath,
    string UpstreamModelId,
    string PlainApiKey,
    string KeyFingerprint,
    BsonDocument? ProxyOwnerDoc,
    BsonDocument? ModelDoc,
    string? LogicalModelId = null,
    string? LogicalModelPublicId = null,
    string? OfferingId = null,
    string? OfferingTargetKind = null,
    string? ExchangeAuthScheme = null,
    string? ExchangeTransformerType = null);

/// <summary>
/// 真实上游探测与测试调用执行器。
/// 负责：安全公网地址校验、代理路由装配、协议适配（OpenAI / Claude / Gemini / Exchange）、
/// 第三方响应 100% 脱敏证据持久化（llmgw_upstream_call_evidence）、以及带 RequestPurpose + IsHealthProbe 的请求日志写入。
/// </summary>
public sealed class UpstreamTestInvoker
{
    // 合法的 1x1 蓝色像素 PNG（68 字节），用于 vision 预设真实多模态输入测试
    private const string TinyTestPngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";

    private const int MaxModelsBodyBytes = 4 * 1024 * 1024;
    private const int MaxInvokeBodyBytes = 512 * 1024;

    private static readonly HttpRequestOptionsKey<bool> EnforcePublicTargetKey = new("KeyLoopEnforcePublicTarget");

    private readonly IMongoDatabase _gatewayDb;
    private readonly IConfiguration _config;
    private readonly string _internalTenantId;
    private readonly ILogger<UpstreamTestInvoker> _logger;
    private readonly HttpClient _directHttp;

    public UpstreamTestInvoker(
        IMongoDatabase gatewayDb,
        IConfiguration config,
        string internalTenantId,
        ILogger<UpstreamTestInvoker> logger)
    {
        _gatewayDb = gatewayDb;
        _config = config;
        _internalTenantId = internalTenantId;
        _logger = logger;
        _directHttp = new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            ConnectCallback = ConnectWithPublicGuardAsync,
        })
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    private IMongoCollection<BsonDocument> EvidenceCollection =>
        _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.UpstreamEvidenceCollection);

    private IMongoCollection<BsonDocument> LogsCollection =>
        _gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");

    private IMongoCollection<BsonDocument> TenantsCollection =>
        _gatewayDb.GetCollection<BsonDocument>("llmgw_tenants");

    private static async ValueTask<Stream> ConnectWithPublicGuardAsync(SocketsHttpConnectionContext context, CancellationToken ct)
    {
        var enforce = context.InitialRequestMessage.Options.TryGetValue(EnforcePublicTargetKey, out var flag) && flag;
        var host = context.DnsEndPoint.Host;
        var addresses = IPAddress.TryParse(host, out var literal)
            ? [literal]
            : await Dns.GetHostAddressesAsync(host, ct);

        if (enforce)
        {
            addresses = addresses.Where(GatewayConfigurationProvisioning.IsSafeExternalExchangeAddress).ToArray();
            if (addresses.Length == 0)
                throw new HttpRequestException("目标解析到了内网、回环或云元数据地址，已拒绝连接");
        }
        if (addresses.Length == 0)
            throw new HttpRequestException("目标域名无法解析到可用地址");

        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            await socket.ConnectAsync(addresses, context.DnsEndPoint.Port, ct);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    public async Task<(ResolvedUpstreamProxy? Proxy, string? Error)> TryResolveProxyAsync(
        string tenantId,
        BsonDocument? upstreamDoc,
        CancellationToken ct)
    {
        try
        {
            var tenantDoc = await TenantsCollection
                .Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId))
                .FirstOrDefaultAsync(ct);
            var globalProxy = UpstreamProxy.Read(tenantDoc);
            var localProxy = UpstreamProxy.Read(upstreamDoc);
            var resolved = UpstreamProxy.Resolve(localProxy, globalProxy, encrypted =>
            {
                var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
                return dec.Success ? dec.PlainText : null;
            });
            return (resolved, null);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
        {
            return (null, ex.Message);
        }
    }

    public async Task<string?> ValidateTargetUrlAsync(
        string tenantId,
        string rawUrl,
        ResolvedUpstreamProxy? proxy,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(rawUrl))
            return "未配置上游 API 地址";

        var probeUrl = rawUrl.Replace("{model}", "probe", StringComparison.Ordinal);
        if (!Uri.TryCreate(probeUrl, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https" or "wss"))
        {
            return "上游地址必须是有效的 HTTP/HTTPS 地址";
        }
        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            return "上游地址不允许包含账号密码段";
        }

        var isPublicOnly = !string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal);
        if (!isPublicOnly) return null;

        if (proxy?.Mode == "custom")
            return UpstreamProxy.ValidateProxyTarget(probeUrl);

        var host = uri.IdnHost.Trim().TrimEnd('.');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase))
            return "外部组织不允许连接 localhost 或内网地址";

        try
        {
            var addresses = IPAddress.TryParse(host, out var literal)
                ? [literal]
                : await Dns.GetHostAddressesAsync(host, ct);
            if (addresses.Length == 0 || addresses.Any(ip => !GatewayConfigurationProvisioning.IsSafeExternalExchangeAddress(ip)))
                return "上游地址不能指向内网、回环、链路本地或云元数据地址";
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException)
        {
            return "上游域名无法完成 DNS 解析，请检查域名拼写或网络连通性";
        }

        return null;
    }

    private HttpClient? CreateProxyHttpClient(string tenantId, ResolvedUpstreamProxy? proxy)
    {
        if (proxy is null) return null;
        var publicOnly = !string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal);
        return new HttpClient(UpstreamProxy.CreateHandler(proxy, publicOnly))
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    /// <summary>
    /// 仅做连接与鉴权验证（不触发模型推理计费），同时在支持模型列表的上游拉回模型 ID 集合。
    /// </summary>
    public async Task<AuthProbeOutcome> VerifyAuthAndModelsAsync(
        string tenantId,
        string correlationId,
        string targetType,
        string targetId,
        string serviceName,
        string protocolOrType,
        string baseUrl,
        string plainKey,
        BsonDocument? proxyOwnerDoc,
        string? exchangeAuthScheme,
        string? exchangeModelHint,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var requestId = "klchk-" + Guid.NewGuid().ToString("N")[..20];
        var fingerprint = KeyLoopPolicy.ComputeSafeFingerprint(plainKey) ?? string.Empty;

        var (proxy, proxyErr) = await TryResolveProxyAsync(tenantId, proxyOwnerDoc, ct);
        if (proxyErr is not null)
        {
            return new AuthProbeOutcome(
                Connected: false, AuthPassed: false, HttpStatus: null, ElapsedMs: 0,
                FailureStage: "connection", FailureKind: "INVALID_PROXY",
                ShortText: "代理配置异常", Reason: proxyErr,
                Next: "请到出口线路设置检查代理地址或重新保存代理密码。",
                DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
        }

        var urlErr = await ValidateTargetUrlAsync(tenantId, baseUrl, proxy, ct);
        if (urlErr is not null)
        {
            return new AuthProbeOutcome(
                Connected: false, AuthPassed: false, HttpStatus: null, ElapsedMs: 0,
                FailureStage: "connection", FailureKind: "INVALID_URL",
                ShortText: "地址不可用", Reason: urlErr,
                Next: "请在连接设置中修改为有效的上游接口地址。",
                DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
        }

        var normalizedProto = NormalizeProtocol(protocolOrType);
        using var proxyClient = CreateProxyHttpClient(tenantId, proxy);
        var client = proxyClient ?? _directHttp;
        var enforcePublic = !string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal);

        if (targetType == "exchange")
        {
            return await VerifyExchangeAuthOnlyAsync(
                client, enforcePublic, tenantId, correlationId, requestId, targetId, serviceName,
                normalizedProto, baseUrl, plainKey, fingerprint, exchangeAuthScheme, exchangeModelHint, timeoutSeconds, ct);
        }

        if (normalizedProto == "claude")
        {
            return await VerifyClaudeAuthAndModelsAsync(
                client, enforcePublic, tenantId, correlationId, requestId, targetType, targetId,
                serviceName, baseUrl, plainKey, fingerprint, timeoutSeconds, ct);
        }

        // 默认 OpenAI 兼容协议：请求 GET {base}/models
        var modelsUrl = ProviderPresets.ResolveModelsUrl(baseUrl);
        var rawResult = await SendAndAuditAsync(
            client, enforcePublic, tenantId, correlationId, requestId, attempt: 1,
            targetType, targetId, serviceName, operation: "models.list",
            method: HttpMethod.Get, url: modelsUrl,
            configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", plainKey),
            jsonBody: null, plainKey: plainKey, keyFingerprint: fingerprint,
            maxBytes: MaxModelsBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        if (!rawResult.ReceivedResponse)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, rawResult.FailureStage);
            return new AuthProbeOutcome(
                Connected: false, AuthPassed: false, HttpStatus: null, ElapsedMs: rawResult.ElapsedMs,
                FailureStage: rawResult.FailureStage, FailureKind: cls.FailureKind,
                ShortText: cls.ShortText, Reason: cls.Reason, Next: cls.Next,
                DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
        }

        if (rawResult.HttpStatus == 407)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(407, null, null, null, null);
            return new AuthProbeOutcome(
                Connected: false, AuthPassed: false, HttpStatus: 407, ElapsedMs: rawResult.ElapsedMs,
                FailureStage: "proxy", FailureKind: cls.FailureKind,
                ShortText: cls.ShortText, Reason: cls.Reason, Next: cls.Next,
                DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
        }

        if (rawResult.HttpStatus is >= 200 and < 300)
        {
            var parsedModels = TryParseModelIds(rawResult.BodyBytes, out var hasBusinessError);
            if (hasBusinessError)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    rawResult.HttpStatus, rawResult.Snapshot.UpstreamErrorCode,
                    rawResult.Snapshot.UpstreamErrorType, rawResult.Snapshot.RedactedUpstreamReason, null);
                return new AuthProbeOutcome(
                    Connected: true, AuthPassed: false, HttpStatus: rawResult.HttpStatus, ElapsedMs: rawResult.ElapsedMs,
                    FailureStage: "auth", FailureKind: cls.FailureKind,
                    ShortText: cls.ShortText, Reason: cls.Reason, Next: cls.Next,
                    DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
            }

            if (parsedModels is null)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(rawResult.HttpStatus, null, null, null, "bad-shape");
                return new AuthProbeOutcome(
                    Connected: true, AuthPassed: false, HttpStatus: rawResult.HttpStatus, ElapsedMs: rawResult.ElapsedMs,
                    FailureStage: "bad-shape", FailureKind: cls.FailureKind,
                    ShortText: cls.ShortText, Reason: cls.Reason, Next: cls.Next,
                    DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
            }

            return new AuthProbeOutcome(
                Connected: true, AuthPassed: true, HttpStatus: rawResult.HttpStatus, ElapsedMs: rawResult.ElapsedMs,
                FailureStage: null, FailureKind: null,
                ShortText: "验证通过", Reason: null, Next: null,
                DiscoveredModelIds: parsedModels, ModelsListUnsupported: false, RequestId: requestId);
        }

        // 部分 OpenAI 兼容网关未实现 GET /models（返回 404/405/501）：退回空结构 POST /chat/completions 做零 token 鉴权校验
        if (rawResult.HttpStatus is 404 or 405 or 501)
        {
            var chatValidateUrl = ResolveOpenAiEndpoint(baseUrl, null, "chat/completions");
            var second = await SendAndAuditAsync(
                client, enforcePublic, tenantId, correlationId, requestId, attempt: 2,
                targetType, targetId, serviceName, operation: "openai.auth.validate",
                method: HttpMethod.Post, url: chatValidateUrl,
                configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", plainKey),
                jsonBody: "{}", plainKey: plainKey, keyFingerprint: fingerprint,
                maxBytes: 64 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

            var totalElapsed = rawResult.ElapsedMs + second.ElapsedMs;
            if (!second.ReceivedResponse)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, second.FailureStage);
                return new AuthProbeOutcome(
                    Connected: false, AuthPassed: false, HttpStatus: null, ElapsedMs: totalElapsed,
                    FailureStage: second.FailureStage, FailureKind: cls.FailureKind,
                    ShortText: cls.ShortText, Reason: cls.Reason, Next: cls.Next,
                    DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId);
            }

            if (KeyLoopPolicy.IsOpenAiZeroTokenAuthValidationPassed(
                    second.HttpStatus,
                    second.Snapshot.ParseSucceeded,
                    second.Snapshot.UpstreamErrorCode,
                    second.Snapshot.UpstreamErrorType,
                    second.Snapshot.RedactedUpstreamReason))
            {
                // 发送带无效控制令牌的空结构对照探测：仅当伪造无效密钥返回 401/403（而非因空 body 返回 400）时，
                // 才能证明上游在参数体校验前已实际查验并接受了候选密钥（防止仅检查 Header 存在性或先验 body 的网关误放行无效密钥）
                var control = await SendAndAuditAsync(
                    client, enforcePublic, tenantId, correlationId, requestId, attempt: 3,
                    targetType, targetId, serviceName, operation: "openai.auth.control",
                    method: HttpMethod.Post, url: chatValidateUrl,
                    configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", "sk-llmgw-invalid-control-probe-000000000000"),
                    jsonBody: "{}", plainKey: plainKey, keyFingerprint: fingerprint,
                    maxBytes: 16 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

                totalElapsed += control.ElapsedMs;
                if (control.ReceivedResponse && control.HttpStatus is 401 or 403)
                {
                    return new AuthProbeOutcome(
                        Connected: true, AuthPassed: true, HttpStatus: 200, ElapsedMs: totalElapsed,
                        FailureStage: null, FailureKind: null,
                        ShortText: "验证通过", Reason: null, Next: null,
                        DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId);
                }

                return new AuthProbeOutcome(
                    Connected: true, AuthPassed: false, HttpStatus: second.HttpStatus, ElapsedMs: totalElapsed,
                    FailureStage: "auth", FailureKind: "AUTH_UNVERIFIABLE_WITHOUT_MODEL",
                    ShortText: "需结合型号试调用确认",
                    Reason: "上游未提供 GET /models 接口，且在校验请求体前未校验密钥，无法仅凭空请求确认密钥有效。",
                    Next: "请确保该供应方下至少有一个型号以通过试调用验证密钥。",
                    DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId,
                    AuthOrderIndeterminate: true);
            }

            var errCls2 = KeyLoopPolicy.ClassifyUpstreamFailure(
                second.HttpStatus, second.Snapshot.UpstreamErrorCode,
                second.Snapshot.UpstreamErrorType, second.Snapshot.RedactedUpstreamReason, null);
            return new AuthProbeOutcome(
                Connected: second.HttpStatus != 407, AuthPassed: false, HttpStatus: second.HttpStatus, ElapsedMs: totalElapsed,
                FailureStage: second.HttpStatus == 407 ? "proxy" : "auth", FailureKind: errCls2.FailureKind,
                ShortText: errCls2.ShortText, Reason: errCls2.Reason, Next: errCls2.Next,
                DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId);
        }

        var errCls = KeyLoopPolicy.ClassifyUpstreamFailure(
            rawResult.HttpStatus, rawResult.Snapshot.UpstreamErrorCode,
            rawResult.Snapshot.UpstreamErrorType, rawResult.Snapshot.RedactedUpstreamReason, null);
        return new AuthProbeOutcome(
            Connected: true, AuthPassed: false, HttpStatus: rawResult.HttpStatus, ElapsedMs: rawResult.ElapsedMs,
            FailureStage: "auth", FailureKind: errCls.FailureKind,
            ShortText: errCls.ShortText, Reason: errCls.Reason, Next: errCls.Next,
            DiscoveredModelIds: null, ModelsListUnsupported: false, RequestId: requestId);
    }

    private async Task<AuthProbeOutcome> VerifyClaudeAuthAndModelsAsync(
        HttpClient client,
        bool enforcePublic,
        string tenantId,
        string correlationId,
        string requestId,
        string targetType,
        string targetId,
        string serviceName,
        string baseUrl,
        string plainKey,
        string fingerprint,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var cleanBase = StripTrailingV1(baseUrl);
        var modelsUrl = $"{cleanBase}/v1/models";
        var first = await SendAndAuditAsync(
            client, enforcePublic, tenantId, correlationId, requestId, attempt: 1,
            targetType, targetId, serviceName, operation: "claude.models.list",
            method: HttpMethod.Get, url: modelsUrl,
            configureHeaders: req =>
            {
                req.Headers.TryAddWithoutValidation("x-api-key", plainKey);
                req.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
            },
            jsonBody: null, plainKey: plainKey, keyFingerprint: fingerprint,
            maxBytes: MaxModelsBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        if (!first.ReceivedResponse)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, first.FailureStage);
            return new AuthProbeOutcome(false, false, null, first.ElapsedMs, first.FailureStage,
                cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
        }

        if (first.HttpStatus is >= 200 and < 300)
        {
            var ids = TryParseModelIds(first.BodyBytes, out var bizErr);
            if (!bizErr && ids is not null)
            {
                return new AuthProbeOutcome(true, true, first.HttpStatus, first.ElapsedMs, null,
                    null, "验证通过", null, null, ids, false, requestId);
            }
        }

        if (first.HttpStatus is 401 or 402 or 403 or 407 or 429 or >= 500)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                first.HttpStatus, first.Snapshot.UpstreamErrorCode,
                first.Snapshot.UpstreamErrorType, first.Snapshot.RedactedUpstreamReason, null);
            return new AuthProbeOutcome(first.HttpStatus != 407, false, first.HttpStatus, first.ElapsedMs, "auth",
                cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
        }

        // 上游不提供 /v1/models（如 404/405）：发空结构 POST /v1/messages 做零 token 鉴权校验
        var messagesUrl = $"{cleanBase}/v1/messages";
        var second = await SendAndAuditAsync(
            client, enforcePublic, tenantId, correlationId, requestId, attempt: 2,
            targetType, targetId, serviceName, operation: "claude.auth.validate",
            method: HttpMethod.Post, url: messagesUrl,
            configureHeaders: req =>
            {
                req.Headers.TryAddWithoutValidation("x-api-key", plainKey);
                req.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
            },
            jsonBody: "{}", plainKey: plainKey, keyFingerprint: fingerprint,
            maxBytes: 64 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

        var totalElapsed = first.ElapsedMs + second.ElapsedMs;
        if (!second.ReceivedResponse)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, second.FailureStage);
            return new AuthProbeOutcome(false, false, null, totalElapsed, second.FailureStage,
                cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
        }

        // Claude 兼容上游：先校验 2xx 为合法 Messages JSON 或 400/422 为结构化参数错误，再通过不带 x-api-key 的对照探测确认鉴权顺序
        if (KeyLoopPolicy.IsClaudeZeroTokenAuthValidationPassed(
                second.HttpStatus,
                second.BodyBytes,
                second.Snapshot.UpstreamErrorCode,
                second.Snapshot.UpstreamErrorType,
                second.Snapshot.RedactedUpstreamReason))
        {
            var control = await SendAndAuditAsync(
                client, enforcePublic, tenantId, correlationId, requestId, attempt: 3,
                targetType, targetId, serviceName, operation: "claude.auth.control",
                method: HttpMethod.Post, url: messagesUrl,
                configureHeaders: req =>
                {
                    req.Headers.TryAddWithoutValidation("x-api-key", "sk-ant-llmgw-invalid-control-probe-000000000000");
                    req.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
                },
                jsonBody: "{}", plainKey: plainKey, keyFingerprint: fingerprint,
                maxBytes: 16 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

            totalElapsed += control.ElapsedMs;
            if (control.ReceivedResponse && control.HttpStatus is 401 or 403)
            {
                return new AuthProbeOutcome(true, true, 200, totalElapsed, null,
                    null, "验证通过", null, null, null, ModelsListUnsupported: true, requestId);
            }

            return new AuthProbeOutcome(
                Connected: true, AuthPassed: false, HttpStatus: second.HttpStatus, ElapsedMs: totalElapsed,
                FailureStage: "auth", FailureKind: "AUTH_UNVERIFIABLE_WITHOUT_MODEL",
                ShortText: "需结合型号试调用确认",
                Reason: "上游未提供 GET /v1/models 接口，且在校验请求体前未校验密钥，无法仅凭空请求确认密钥有效。",
                Next: "请确保该供应方下至少有一个型号以通过试调用验证密钥。",
                DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId,
                AuthOrderIndeterminate: true);
        }

        var errCls2 = KeyLoopPolicy.ClassifyUpstreamFailure(
            second.HttpStatus, second.Snapshot.UpstreamErrorCode,
            second.Snapshot.UpstreamErrorType, second.Snapshot.RedactedUpstreamReason, null);
        return new AuthProbeOutcome(true, false, second.HttpStatus, totalElapsed, "auth",
            errCls2.FailureKind, errCls2.ShortText, errCls2.Reason, errCls2.Next, null, true, requestId);
    }

    private async Task<AuthProbeOutcome> VerifyExchangeAuthOnlyAsync(
        HttpClient client,
        bool enforcePublic,
        string tenantId,
        string correlationId,
        string requestId,
        string targetId,
        string serviceName,
        string transformerOrProto,
        string targetUrlTemplate,
        string plainKey,
        string fingerprint,
        string? authScheme,
        string? modelHint,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var probeUrl = targetUrlTemplate.Replace("{model}", string.IsNullOrWhiteSpace(modelHint) ? "gemini-2.0-flash" : modelHint, StringComparison.Ordinal);
        if (probeUrl.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            probeUrl = "https://" + probeUrl["wss://".Length..];

        // Gemini 原生可零成本打 /v1beta/models 精确验活
        var isGemini = transformerOrProto.Contains("gemini", StringComparison.OrdinalIgnoreCase)
            || probeUrl.Contains("generativelanguage.googleapis.com", StringComparison.OrdinalIgnoreCase);

        if (isGemini && Uri.TryCreate(probeUrl, UriKind.Absolute, out var gUri))
        {
            var geminiModelsUrl = $"{gUri.Scheme}://{gUri.Authority}/v1beta/models";
            var gRes = await SendAndAuditAsync(
                client, enforcePublic, tenantId, correlationId, requestId, attempt: 1,
                "exchange", targetId, serviceName, operation: "gemini.models.list",
                method: HttpMethod.Get, url: geminiModelsUrl,
                configureHeaders: req => ApplyExchangeAuthHeader(req, authScheme ?? "x-goog-api-key", plainKey),
                jsonBody: null, plainKey: plainKey, keyFingerprint: fingerprint,
                maxBytes: MaxModelsBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

            if (!gRes.ReceivedResponse)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, gRes.FailureStage);
                return new AuthProbeOutcome(false, false, null, gRes.ElapsedMs, gRes.FailureStage,
                    cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
            }
            if (gRes.HttpStatus is >= 200 and < 300)
            {
                if (HasValidGeminiModelsPayload(gRes.BodyBytes))
                {
                    return new AuthProbeOutcome(true, true, gRes.HttpStatus, gRes.ElapsedMs, null,
                        null, "验证通过", null, null, null, ModelsListUnsupported: true, requestId);
                }
                var badCls = KeyLoopPolicy.ClassifyUpstreamFailure(gRes.HttpStatus, null, null, null, "bad-shape");
                return new AuthProbeOutcome(true, false, gRes.HttpStatus, gRes.ElapsedMs, "auth",
                    badCls.FailureKind, badCls.ShortText, badCls.Reason, badCls.Next, null, true, requestId);
            }
            var gCls = KeyLoopPolicy.ClassifyUpstreamFailure(
                gRes.HttpStatus, gRes.Snapshot.UpstreamErrorCode,
                gRes.Snapshot.UpstreamErrorType, gRes.Snapshot.RedactedUpstreamReason, null);
            return new AuthProbeOutcome(gRes.HttpStatus != 407, false, gRes.HttpStatus, gRes.ElapsedMs, "auth",
                gCls.FailureKind, gCls.ShortText, gCls.Reason, gCls.Next, null, true, requestId);
        }

        var exRes = await SendAndAuditAsync(
            client, enforcePublic, tenantId, correlationId, requestId, attempt: 1,
            "exchange", targetId, serviceName, operation: "exchange.auth.probe",
            method: HttpMethod.Get, url: probeUrl,
            configureHeaders: req => ApplyExchangeAuthHeader(req, authScheme, plainKey),
            jsonBody: null, plainKey: plainKey, keyFingerprint: fingerprint,
            maxBytes: 64 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

        if (!exRes.ReceivedResponse)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, null, null, null, exRes.FailureStage);
            return new AuthProbeOutcome(false, false, null, exRes.ElapsedMs, exRes.FailureStage,
                cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
        }

        if (exRes.HttpStatus is 401 or 402 or 403 or 407 or 429 or >= 500)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                exRes.HttpStatus, exRes.Snapshot.UpstreamErrorCode,
                exRes.Snapshot.UpstreamErrorType, exRes.Snapshot.RedactedUpstreamReason, null);
            return new AuthProbeOutcome(exRes.HttpStatus != 407, false, exRes.HttpStatus, exRes.ElapsedMs, "auth",
                cls.FailureKind, cls.ShortText, cls.Reason, cls.Next, null, true, requestId);
        }

        if (exRes.HttpStatus is >= 200 and < 300 && HasValidJsonObjectWithoutError(exRes.BodyBytes))
        {
            var exControl = await SendAndAuditAsync(
                client, enforcePublic, tenantId, correlationId, requestId, attempt: 2,
                "exchange", targetId, serviceName, operation: "exchange.auth.control",
                method: HttpMethod.Get, url: probeUrl,
                configureHeaders: req => ApplyExchangeAuthHeader(req, authScheme, "sk-llmgw-invalid-control-probe-000000000000"),
                jsonBody: null, plainKey: plainKey, keyFingerprint: fingerprint,
                maxBytes: 16 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

            var exTotalElapsed = exRes.ElapsedMs + exControl.ElapsedMs;
            if (exControl.ReceivedResponse && exControl.HttpStatus is 401 or 403)
            {
                return new AuthProbeOutcome(true, true, exRes.HttpStatus, exTotalElapsed, null,
                    null, "验证通过", null, null, null, ModelsListUnsupported: true, requestId);
            }
        }

        // 转接端点对 GET 返回 404/405/400/重定向或未在 GET 阶段校验密钥：不能在无证据下记为鉴权通过，标记为未确认
        return new AuthProbeOutcome(
            Connected: true, AuthPassed: false, HttpStatus: exRes.HttpStatus, ElapsedMs: exRes.ElapsedMs,
            FailureStage: "auth", FailureKind: "AUTH_UNVERIFIABLE_WITHOUT_MODEL",
            ShortText: "需结合型号试调用确认",
            Reason: "转接端点仅接受 POST 推理请求或未在 GET 阶段校验密钥，无法仅凭零费用 GET 探测确认密钥有效。",
            Next: "请通过绑定该转接上游的公开模型执行试调用验证。",
            DiscoveredModelIds: null, ModelsListUnsupported: true, RequestId: requestId,
            AuthOrderIndeterminate: true);
    }

    /// <summary>
    /// 对单个型号执行一次最小验证调用（用于 B2 Step 4 invoke、B3 轮换自动测试、B6 型号定时探测）。
    /// </summary>
    public async Task<ModelInvokeOutcome> InvokeMinimalModelProbeAsync(
        ResolvedInvokeTarget target,
        string correlationId,
        string requestPurpose,
        bool writeRequestLog,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var requestId = "klreq-" + Guid.NewGuid().ToString("N")[..20];
        var (proxy, proxyErr) = await TryResolveProxyAsync(target.TenantId, target.ProxyOwnerDoc, ct);
        if (proxyErr is not null)
        {
            var outcome = new ModelInvokeOutcome(false, null, null, 0, null, null, null, string.Empty,
                "INVALID_PROXY", proxyErr, "请检查出口线路代理配置。", requestId);
            if (writeRequestLog) await WriteProbeRequestLogAsync(target, outcome, requestPurpose, "ping", isStreaming: false);
            return outcome;
        }

        var urlErr = await ValidateTargetUrlAsync(target.TenantId, target.BaseUrl, proxy, ct);
        if (urlErr is not null)
        {
            var outcome = new ModelInvokeOutcome(false, null, null, 0, null, null, null, string.Empty,
                "INVALID_URL", urlErr, "请核对上游 API 地址。", requestId);
            if (writeRequestLog) await WriteProbeRequestLogAsync(target, outcome, requestPurpose, "ping", isStreaming: false);
            return outcome;
        }

        using var proxyClient = CreateProxyHttpClient(target.TenantId, proxy);
        var client = proxyClient ?? _directHttp;
        var enforcePublic = !string.Equals(target.TenantId, _internalTenantId, StringComparison.Ordinal);

        var caps = target.ModelDoc is not null ? KeyLoopPolicy.ReadEnabledCapabilities(target.ModelDoc) : new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var inferred = ProviderPresets.InferCapabilities(target.UpstreamModelId);
        var isImageGen = (target.ModelDoc?.AsNullableBool("IsImageGen") == true)
            || caps.Contains("image_generation") || caps.Contains("generation")
            || (caps.Count == 0 && inferred.Contains("image_generation"));
        var isEmbedding = caps.Contains("embedding") || (caps.Count == 0 && inferred.Contains("embedding"));
        var hasChatLike = caps.Contains("chat") || caps.Contains("code") || caps.Contains("vision") || caps.Contains("intent");

        ModelInvokeOutcome finalOutcome;
        if (isImageGen && !hasChatLike && target.TargetType != "exchange")
        {
            finalOutcome = await ProbeImageModelMetadataAsync(client, enforcePublic, target, correlationId, requestId, timeoutSeconds, ct);
        }
        else if (isEmbedding && !hasChatLike)
        {
            finalOutcome = await InvokeEmbeddingProbeAsync(client, enforcePublic, target, correlationId, requestId, "ping", timeoutSeconds, ct);
        }
        else
        {
            finalOutcome = await InvokeNonStreamingChatProbeAsync(client, enforcePublic, target, correlationId, requestId, "Reply with OK.", maxTokens: 16, timeoutSeconds, ct);
        }

        if (writeRequestLog)
        {
            await WriteProbeRequestLogAsync(target, finalOutcome, requestPurpose, "Reply with OK.", isStreaming: false);
        }
        return finalOutcome;
    }

    /// <summary>
    /// 流式执行型号测试（B5 POST /gw/models/{id}/tests），实时回调 onDelta，并持久化脱敏证据与请求日志。
    /// </summary>
    public async Task<ModelInvokeOutcome> InvokeStreamingModelTestAsync(
        ResolvedInvokeTarget target,
        string correlationId,
        string preset,
        string userMessage,
        Func<string, Task> onDelta,
        int timeoutSeconds,
        CancellationToken ct,
        string? requestId = null)
    {
        requestId = string.IsNullOrWhiteSpace(requestId)
            ? "klmt-" + Guid.NewGuid().ToString("N")[..20]
            : requestId.Trim();
        var (proxy, proxyErr) = await TryResolveProxyAsync(target.TenantId, target.ProxyOwnerDoc, ct);
        if (proxyErr is not null)
        {
            var errOut = new ModelInvokeOutcome(false, null, null, 0, null, null, null, string.Empty,
                "INVALID_PROXY", proxyErr, "请检查出口代理设置。", requestId);
            await WriteProbeRequestLogAsync(target, errOut, KeyLoopConstants.PurposeModelTest, userMessage, isStreaming: true);
            return errOut;
        }

        var urlErr = await ValidateTargetUrlAsync(target.TenantId, target.BaseUrl, proxy, ct);
        if (urlErr is not null)
        {
            var errOut = new ModelInvokeOutcome(false, null, null, 0, null, null, null, string.Empty,
                "INVALID_URL", urlErr, "请核对上游 API 地址。", requestId);
            await WriteProbeRequestLogAsync(target, errOut, KeyLoopConstants.PurposeModelTest, userMessage, isStreaming: true);
            return errOut;
        }

        using var proxyClient = CreateProxyHttpClient(target.TenantId, proxy);
        var client = proxyClient ?? _directHttp;
        var enforcePublic = !string.Equals(target.TenantId, _internalTenantId, StringComparison.Ordinal);

        var caps = target.ModelDoc is not null ? KeyLoopPolicy.ReadEnabledCapabilities(target.ModelDoc) : new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var inferred = ProviderPresets.InferCapabilities(target.UpstreamModelId);
        var isImageGen = (target.ModelDoc?.AsNullableBool("IsImageGen") == true)
            || caps.Contains("image_generation") || caps.Contains("generation")
            || (caps.Count == 0 && inferred.Contains("image_generation"));
        var isEmbedding = caps.Contains("embedding") || (caps.Count == 0 && inferred.Contains("embedding"));
        var hasChatLike = caps.Contains("chat") || caps.Contains("code") || caps.Contains("vision") || caps.Contains("intent");

        ModelInvokeOutcome outcome;
        if (isImageGen && !hasChatLike)
        {
            if (target.TargetType == "exchange")
            {
                var exProbe = await VerifyExchangeAuthOnlyAsync(
                    client, enforcePublic, target.TenantId, correlationId, requestId,
                    target.TargetId, target.ProviderName, target.ExchangeTransformerType ?? target.Protocol,
                    target.BaseUrl, target.PlainApiKey, target.KeyFingerprint,
                    target.ExchangeAuthScheme, target.UpstreamModelId, timeoutSeconds, ct);
                outcome = exProbe.AuthPassed
                    ? new ModelInvokeOutcome(true, exProbe.HttpStatus ?? 200, exProbe.ElapsedMs, exProbe.ElapsedMs,
                        0, 0, 0m, $"转接上游已确认生图线路 {target.UpstreamModelId} 鉴权与连通正常（未触发高成本出图）。", null, null, null, requestId)
                    : new ModelInvokeOutcome(false, exProbe.HttpStatus, null, exProbe.ElapsedMs,
                        null, null, null, string.Empty, exProbe.FailureKind, exProbe.Reason, exProbe.Next, requestId);
            }
            else
            {
                outcome = await ProbeImageModelMetadataAsync(client, enforcePublic, target, correlationId, requestId, timeoutSeconds, ct);
            }
            if (outcome.Passed && !string.IsNullOrEmpty(outcome.Text))
                await onDelta(outcome.Text);
        }
        else if (isEmbedding && !hasChatLike)
        {
            outcome = await InvokeEmbeddingProbeAsync(client, enforcePublic, target, correlationId, requestId, userMessage, timeoutSeconds, ct);
            if (outcome.Passed && !string.IsNullOrEmpty(outcome.Text))
                await onDelta(outcome.Text);
        }
        else
        {
            var proto = NormalizeProtocol(target.Protocol);
            if (target.TargetType == "exchange" && (target.ExchangeTransformerType?.Contains("gemini", StringComparison.OrdinalIgnoreCase) == true))
            {
                outcome = await InvokeGeminiModelTestAsync(client, enforcePublic, target, correlationId, requestId, preset, userMessage, onDelta, timeoutSeconds, ct);
            }
            else if (proto == "claude")
            {
                outcome = await InvokeClaudeStreamingTestAsync(client, enforcePublic, target, correlationId, requestId, preset, userMessage, onDelta, timeoutSeconds, ct);
            }
            else
            {
                outcome = await InvokeOpenAiStreamingTestAsync(client, enforcePublic, target, correlationId, requestId, preset, userMessage, onDelta, timeoutSeconds, ct);
            }
        }

        await WriteProbeRequestLogAsync(target, outcome, KeyLoopConstants.PurposeModelTest, userMessage, isStreaming: true);
        return outcome;
    }

    private async Task<ModelInvokeOutcome> ProbeImageModelMetadataAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var modelsBase = ProviderPresets.ResolveModelsUrl(target.BaseUrl);
        var singleModelUrl = $"{modelsBase}/{Uri.EscapeDataString(target.UpstreamModelId)}";
        var res = await SendAndAuditAsync(
            client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
            target.TargetType, target.TargetId, target.ProviderName, operation: "models.get",
            method: HttpMethod.Get, url: singleModelUrl,
            configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey),
            jsonBody: null, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
            maxBytes: 64 * 1024, timeoutSeconds: timeoutSeconds, ct: ct);

        var singleGotInvalid2xx = false;
        var singleHadIdMismatch = false;
        if (res.ReceivedResponse && res.HttpStatus is >= 200 and < 300)
        {
            if (KeyLoopPolicy.TryValidateSingleModelMetadataJson(
                    res.BodyBytes, target.UpstreamModelId, out var hasBizErr, out var idMismatch))
            {
                var summary = $"上游已确认该密钥可访问生图型号 {target.UpstreamModelId}（未触发高成本出图）。";
                return new ModelInvokeOutcome(true, res.HttpStatus, res.ElapsedMs, res.ElapsedMs, 0, 0, 0m, summary, null, null, null, requestId);
            }

            if (hasBizErr)
            {
                var bizCls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                    res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    bizCls.FailureKind, bizCls.Reason, bizCls.Next, requestId);
            }

            // 某些兼容网关对不支持的 GET /models/{id} 回退返回 200 HTML 或通用包装 JSON，继续尝试 GET /models 列表确认
            singleGotInvalid2xx = true;
            singleHadIdMismatch = idMismatch;
        }

        // 部分兼容网关不支持 GET /models/{id}（返回 404/405 或通用 200 回退），退回 GET /models 核对该型号是否在列表中
        if (res.ReceivedResponse && (res.HttpStatus is 404 or 405 || singleGotInvalid2xx))
        {
            var listRes = await SendAndAuditAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 2,
                target.TargetType, target.TargetId, target.ProviderName, operation: "models.list",
                method: HttpMethod.Get, url: modelsBase,
                configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey),
                jsonBody: null, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
                maxBytes: MaxModelsBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

            var totalMs = res.ElapsedMs + listRes.ElapsedMs;
            if (listRes.ReceivedResponse && listRes.HttpStatus is >= 200 and < 300)
            {
                var ids = TryParseModelIds(listRes.BodyBytes, out var listBizErr);
                if (listBizErr)
                {
                    var listBizCls = KeyLoopPolicy.ClassifyUpstreamFailure(
                        listRes.HttpStatus, listRes.Snapshot.UpstreamErrorCode,
                        listRes.Snapshot.UpstreamErrorType, listRes.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                    return new ModelInvokeOutcome(false, listRes.HttpStatus, null, totalMs, null, null, null, string.Empty,
                        listBizCls.FailureKind, listBizCls.Reason, listBizCls.Next, requestId);
                }
                if (ids is not null && ids.Contains(target.UpstreamModelId))
                {
                    var summary = $"上游型号清单包含生图型号 {target.UpstreamModelId}，密钥鉴权通过。";
                    return new ModelInvokeOutcome(true, listRes.HttpStatus, totalMs, totalMs, 0, 0, 0m, summary, null, null, null, requestId);
                }
                if (ids is not null)
                {
                    var missingCls = KeyLoopPolicy.ClassifyUpstreamFailure(404, null, null, null, null, forModelInvoke: true);
                    return new ModelInvokeOutcome(false, 404, null, totalMs, null, null, null, string.Empty,
                        missingCls.FailureKind, missingCls.Reason, missingCls.Next, requestId);
                }
            }
            else if (!listRes.ReceivedResponse || listRes.HttpStatus is not (404 or 405 or 501))
            {
                // 回退 GET /models 遇到明确的鉴权、额度、限流、5xx 或网络故障时，优先报告真实上游拒绝原因
                var listFailCls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    listRes.HttpStatus, listRes.Snapshot.UpstreamErrorCode,
                    listRes.Snapshot.UpstreamErrorType, listRes.Snapshot.RedactedUpstreamReason, listRes.FailureStage, forModelInvoke: true);
                return new ModelInvokeOutcome(false, listRes.HttpStatus, null, totalMs, null, null, null, string.Empty,
                    listFailCls.FailureKind, listFailCls.Reason, listFailCls.Next, requestId);
            }

            if (singleGotInvalid2xx)
            {
                if (singleHadIdMismatch)
                {
                    var mismatchCls = KeyLoopPolicy.ClassifyUpstreamFailure(404, null, null, null, null, forModelInvoke: true);
                    return new ModelInvokeOutcome(false, 404, null, totalMs, null, null, null, string.Empty,
                        mismatchCls.FailureKind, mismatchCls.Reason, mismatchCls.Next, requestId);
                }
                var badShapeCls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, totalMs, null, null, null, string.Empty,
                    badShapeCls.FailureKind, badShapeCls.Reason, badShapeCls.Next, requestId);
            }
        }

        var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
            res.HttpStatus, res.Snapshot.UpstreamErrorCode,
            res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, res.FailureStage, forModelInvoke: true);
        return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
            cls.FailureKind, cls.Reason, cls.Next, requestId);
    }

    private async Task<ModelInvokeOutcome> InvokeEmbeddingProbeAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string inputText,
        int timeoutSeconds,
        CancellationToken ct)
    {
        if (target.TargetType == "exchange")
        {
            var exTransformer = target.ExchangeTransformerType?.ToLowerInvariant() ?? string.Empty;
            var resolvedExUrl = KeyLoopPolicy.ResolveExchangeInvokeUrl(target.BaseUrl, target.UpstreamModelId);
            var isGeminiEx = exTransformer.Contains("gemini", StringComparison.OrdinalIgnoreCase)
                || resolvedExUrl.Contains("generativelanguage.googleapis.com", StringComparison.OrdinalIgnoreCase);

            if (isGeminiEx || exTransformer is not ("" or "passthrough" or "openai" or "openai-compatible"))
            {
                var exProbe = await VerifyExchangeAuthOnlyAsync(
                    client, enforcePublic, target.TenantId, correlationId, requestId,
                    target.TargetId, target.ProviderName, isGeminiEx ? "gemini" : exTransformer, target.BaseUrl,
                    target.PlainApiKey, target.KeyFingerprint, target.ExchangeAuthScheme, target.UpstreamModelId, timeoutSeconds, ct);
                return exProbe.AuthPassed
                    ? new ModelInvokeOutcome(true, exProbe.HttpStatus ?? 200, exProbe.ElapsedMs, exProbe.ElapsedMs,
                        null, null, 0m, "转接上游向量线路鉴权与连通探测通过", null, null, null, requestId)
                    : new ModelInvokeOutcome(false, exProbe.HttpStatus, null, exProbe.ElapsedMs,
                        null, null, null, string.Empty, exProbe.FailureKind, exProbe.Reason, exProbe.Next, requestId);
            }
        }

        var url = target.TargetType == "exchange"
            ? KeyLoopPolicy.ResolveExchangeInvokeUrl(target.BaseUrl, target.UpstreamModelId)
            : ResolveOpenAiEndpoint(target.BaseUrl, target.EndpointPath, "embeddings");
        var body = new JsonObject
        {
            ["model"] = target.UpstreamModelId,
            ["input"] = string.IsNullOrWhiteSpace(inputText) ? "ping" : inputText,
        }.ToJsonString();

        var res = await SendAndAuditAsync(
            client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
            target.TargetType, target.TargetId, target.ProviderName, operation: "embeddings.invoke",
            method: HttpMethod.Post, url: url,
            configureHeaders: req =>
            {
                if (target.TargetType == "exchange")
                    ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme, target.PlainApiKey);
                else
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey);
            },
            jsonBody: body, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
            maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        if (!res.ReceivedResponse || res.HttpStatus is not (>= 200 and < 300))
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, res.FailureStage, forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }

        int? promptTokens = null;
        int? dims = null;
        try
        {
            using var doc = JsonDocument.Parse(res.BodyBytes);
            var root = doc.RootElement;
            if (root.TryGetProperty("error", out var errEl) && errEl.ValueKind != JsonValueKind.Null)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                    res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }
            if (root.TryGetProperty("data", out var dataArr) && dataArr.ValueKind == JsonValueKind.Array && dataArr.GetArrayLength() > 0)
            {
                var firstItem = dataArr[0];
                if (firstItem.TryGetProperty("embedding", out var emb) && emb.ValueKind == JsonValueKind.Array)
                    dims = emb.GetArrayLength();
            }
            if (root.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object
                && usageEl.TryGetProperty("prompt_tokens", out var pt) && pt.TryGetInt32(out var ptVal))
            {
                promptTokens = ptVal;
            }
        }
        catch (JsonException)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }

        if (dims is not > 0)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }

        var cost = ComputeModelActualCostUsd(target.ModelDoc, promptTokens ?? 4, 0, isEmbedding: true);
        var replyText = $"向量生成成功（维度 {dims.Value}）";
        return new ModelInvokeOutcome(true, res.HttpStatus, res.ElapsedMs, res.ElapsedMs,
            promptTokens, 0, cost, replyText, null, null, null, requestId);
    }

    private async Task<ModelInvokeOutcome> InvokeNonStreamingChatProbeAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string prompt,
        int maxTokens,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var proto = NormalizeProtocol(target.Protocol);
        if (target.TargetType == "exchange")
        {
            return await InvokeExchangeMinimalProbeAsync(client, enforcePublic, target, correlationId, requestId, prompt, maxTokens, timeoutSeconds, ct);
        }

        if (proto == "claude")
        {
            var cleanBase = StripTrailingV1(target.BaseUrl);
            var url = string.IsNullOrWhiteSpace(target.EndpointPath)
                ? $"{cleanBase}/v1/messages"
                : CombineBaseAndPath(cleanBase, target.EndpointPath);
            var body = new JsonObject
            {
                ["model"] = target.UpstreamModelId,
                ["max_tokens"] = maxTokens,
                ["messages"] = new JsonArray { new JsonObject { ["role"] = "user", ["content"] = prompt } },
            }.ToJsonString();

            var res = await SendAndAuditAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
                target.TargetType, target.TargetId, target.ProviderName, operation: "claude.messages.invoke",
                method: HttpMethod.Post, url: url,
                configureHeaders: req =>
                {
                    req.Headers.TryAddWithoutValidation("x-api-key", target.PlainApiKey);
                    req.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
                },
                jsonBody: body, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
                maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

            return await FinalizeAndReconcileEvidenceAsync(res, ParseNonStreamingChatResult(target, res, requestId, isClaude: true), target.PlainApiKey);
        }

        // OpenAI 兼容协议
        var chatUrl = ResolveOpenAiEndpoint(target.BaseUrl, target.EndpointPath, "chat/completions");
        var preferCompletionTokens = LooksLikeOpenAiReasoningModel(target.UpstreamModelId);
        var openAiBody = BuildOpenAiMinimalBody(target.UpstreamModelId, prompt, maxTokens, preferCompletionTokens);

        var firstRes = await SendAndAuditAsync(
            client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
            target.TargetType, target.TargetId, target.ProviderName, operation: "openai.chat.invoke",
            method: HttpMethod.Post, url: chatUrl,
            configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey),
            jsonBody: openAiBody, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
            maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        // 自适应兼容：仅当上游明确拒绝当前 token 上限参数名（而非数值越界）时才翻转参数名重试一次
        if (firstRes.ReceivedResponse && firstRes.HttpStatus == 400
            && KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(preferCompletionTokens, firstRes.Snapshot.RedactedUpstreamReason))
        {
            var retryBody = BuildOpenAiMinimalBody(target.UpstreamModelId, prompt, Math.Max(32, maxTokens), !preferCompletionTokens);
            var secondRes = await SendAndAuditAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 2,
                target.TargetType, target.TargetId, target.ProviderName, operation: "openai.chat.invoke",
                method: HttpMethod.Post, url: chatUrl,
                configureHeaders: req => req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey),
                jsonBody: retryBody, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
                maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);
            return await FinalizeAndReconcileEvidenceAsync(secondRes, ParseNonStreamingChatResult(target, secondRes, requestId, isClaude: false), target.PlainApiKey);
        }

        return await FinalizeAndReconcileEvidenceAsync(firstRes, ParseNonStreamingChatResult(target, firstRes, requestId, isClaude: false), target.PlainApiKey);
    }

    private async Task<ModelInvokeOutcome> InvokeExchangeMinimalProbeAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string prompt,
        int maxTokens,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var url = target.BaseUrl.Replace("{model}", Uri.EscapeDataString(target.UpstreamModelId), StringComparison.Ordinal);
        if (url.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            url = "https://" + url["wss://".Length..];

        var isGemini = (target.ExchangeTransformerType?.Contains("gemini", StringComparison.OrdinalIgnoreCase) == true)
            || url.Contains("generativelanguage.googleapis.com", StringComparison.OrdinalIgnoreCase);

        if (isGemini)
        {
            var geminiBody = new JsonObject
            {
                ["contents"] = new JsonArray
                {
                    new JsonObject
                    {
                        ["role"] = "user",
                        ["parts"] = new JsonArray { new JsonObject { ["text"] = prompt } },
                    },
                },
                ["generationConfig"] = new JsonObject { ["maxOutputTokens"] = Math.Max(16, maxTokens) },
            }.ToJsonString();

            var gRes = await SendAndAuditAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
                "exchange", target.TargetId, target.ProviderName, operation: "gemini.generateContent",
                method: HttpMethod.Post, url: url,
                configureHeaders: req => ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme ?? "x-goog-api-key", target.PlainApiKey),
                jsonBody: geminiBody, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
                maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

            return await FinalizeAndReconcileEvidenceAsync(gRes, ParseGeminiInvokeResult(target, gRes, requestId), target.PlainApiKey);
        }

        // 其他非对话专用转换器（如 fal 图片分层、火山视频、豆包语音）不盲发图像/视频付费任务，改用鉴权探测
        var transformer = target.ExchangeTransformerType?.ToLowerInvariant() ?? string.Empty;
        if (transformer is not ("" or "passthrough" or "openai" or "openai-compatible"))
        {
            var probe = await VerifyExchangeAuthOnlyAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId,
                target.TargetId, target.ProviderName, transformer, target.BaseUrl,
                target.PlainApiKey, target.KeyFingerprint, target.ExchangeAuthScheme, target.UpstreamModelId, timeoutSeconds, ct);

            return probe.AuthPassed
                ? new ModelInvokeOutcome(true, probe.HttpStatus ?? 200, probe.ElapsedMs, probe.ElapsedMs,
                    null, null, 0m, "转接上游连接与鉴权探测通过", null, null, null, requestId)
                : new ModelInvokeOutcome(false, probe.HttpStatus, null, probe.ElapsedMs,
                    null, null, null, string.Empty, probe.FailureKind, probe.Reason, probe.Next, requestId);
        }

        var preferCompletionTokens = LooksLikeOpenAiReasoningModel(target.UpstreamModelId);
        var body = BuildOpenAiMinimalBody(target.UpstreamModelId, prompt, maxTokens, useCompletionTokens: preferCompletionTokens);
        var res = await SendAndAuditAsync(
            client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
            "exchange", target.TargetId, target.ProviderName, operation: "exchange.chat.invoke",
            method: HttpMethod.Post, url: url,
            configureHeaders: req => ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme, target.PlainApiKey),
            jsonBody: body, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
            maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        if (res.ReceivedResponse && res.HttpStatus == 400
            && KeyLoopPolicy.ShouldFlipOpenAiTokenParameterName(preferCompletionTokens, res.Snapshot.RedactedUpstreamReason))
        {
            var retryBody = BuildOpenAiMinimalBody(target.UpstreamModelId, prompt, Math.Max(32, maxTokens), !preferCompletionTokens);
            var secondRes = await SendAndAuditAsync(
                client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 2,
                "exchange", target.TargetId, target.ProviderName, operation: "exchange.chat.invoke",
                method: HttpMethod.Post, url: url,
                configureHeaders: req => ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme, target.PlainApiKey),
                jsonBody: retryBody, plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
                maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);
            return await FinalizeAndReconcileEvidenceAsync(secondRes, ParseNonStreamingChatResult(target, secondRes, requestId, isClaude: false), target.PlainApiKey);
        }

        return await FinalizeAndReconcileEvidenceAsync(res, ParseNonStreamingChatResult(target, res, requestId, isClaude: false), target.PlainApiKey);
    }

    private ModelInvokeOutcome ParseNonStreamingChatResult(
        ResolvedInvokeTarget target,
        RawHttpAuditOutcome res,
        string requestId,
        bool isClaude)
    {
        if (!res.ReceivedResponse || res.HttpStatus is not (>= 200 and < 300))
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, res.FailureStage, forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }

        try
        {
            using var doc = JsonDocument.Parse(res.BodyBytes);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }

            if (root.TryGetProperty("error", out var errEl) && errEl.ValueKind != JsonValueKind.Null)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                    res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }

            int? inTok = null;
            int? outTok = null;
            var textSb = new StringBuilder();

            if (isClaude)
            {
                if (root.TryGetProperty("type", out var msgType) && msgType.ValueKind == JsonValueKind.String)
                {
                    var typeVal = msgType.GetString();
                    if (string.Equals(typeVal, "error", StringComparison.OrdinalIgnoreCase))
                    {
                        var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                            res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                            res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                        return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                            cls.FailureKind, cls.Reason, cls.Next, requestId);
                    }
                    if (!string.Equals(typeVal, "message", StringComparison.OrdinalIgnoreCase))
                    {
                        var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                        return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                            cls.FailureKind, cls.Reason, cls.Next, requestId);
                    }
                }
                if (!root.TryGetProperty("content", out var contentArr)
                    || contentArr.ValueKind != JsonValueKind.Array
                    || contentArr.GetArrayLength() == 0
                    || contentArr[0].ValueKind != JsonValueKind.Object)
                {
                    var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                    return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                        cls.FailureKind, cls.Reason, cls.Next, requestId);
                }
                foreach (var blk in contentArr.EnumerateArray())
                {
                    if (blk.ValueKind == JsonValueKind.Object && blk.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                        textSb.Append(t.GetString());
                }
                if (root.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
                {
                    if (u.TryGetProperty("input_tokens", out var it) && it.TryGetInt32(out var iv)) inTok = iv;
                    if (u.TryGetProperty("output_tokens", out var ot) && ot.TryGetInt32(out var ov)) outTok = ov;
                }
            }
            else
            {
                if (!root.TryGetProperty("choices", out var choices)
                    || choices.ValueKind != JsonValueKind.Array
                    || choices.GetArrayLength() == 0
                    || choices[0].ValueKind != JsonValueKind.Object
                    || !HasValidOpenAiChoicePayload(choices[0]))
                {
                    var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                    return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                        cls.FailureKind, cls.Reason, cls.Next, requestId);
                }
                if (choices[0].TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.Object)
                {
                    if (msg.TryGetProperty("content", out var c) && c.ValueKind == JsonValueKind.String)
                        textSb.Append(c.GetString());
                }
                else if (choices[0].TryGetProperty("text", out var rawTxt) && rawTxt.ValueKind == JsonValueKind.String)
                {
                    textSb.Append(rawTxt.GetString());
                }
                if (root.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
                {
                    if (u.TryGetProperty("prompt_tokens", out var it) && it.TryGetInt32(out var iv)) inTok = iv;
                    if (u.TryGetProperty("completion_tokens", out var ot) && ot.TryGetInt32(out var ov)) outTok = ov;
                }
            }

            var cost = ComputeModelActualCostUsd(target.ModelDoc, inTok, outTok, isEmbedding: false);
            return new ModelInvokeOutcome(true, res.HttpStatus, res.ElapsedMs, res.ElapsedMs,
                inTok, outTok, cost, textSb.ToString(), null, null, null, requestId);
        }
        catch (JsonException)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }
    }

    private ModelInvokeOutcome ParseGeminiInvokeResult(
        ResolvedInvokeTarget target,
        RawHttpAuditOutcome res,
        string requestId)
    {
        if (!res.ReceivedResponse || res.HttpStatus is not (>= 200 and < 300))
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, res.FailureStage, forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }

        try
        {
            using var doc = JsonDocument.Parse(res.BodyBytes);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }
            if (root.TryGetProperty("error", out var errEl) && errEl.ValueKind != JsonValueKind.Null)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(
                    res.HttpStatus, res.Snapshot.UpstreamErrorCode,
                    res.Snapshot.UpstreamErrorType, res.Snapshot.RedactedUpstreamReason, null, forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }
            if (!root.TryGetProperty("candidates", out var cands) || cands.ValueKind != JsonValueKind.Array || cands.GetArrayLength() == 0)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
                return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }
            int? inTok = null;
            int? outTok = null;
            var sb = new StringBuilder();
            if (cands[0].ValueKind == JsonValueKind.Object
                && cands[0].TryGetProperty("content", out var content)
                && content.ValueKind == JsonValueKind.Object
                && content.TryGetProperty("parts", out var parts)
                && parts.ValueKind == JsonValueKind.Array)
            {
                foreach (var p in parts.EnumerateArray())
                {
                    if (p.ValueKind == JsonValueKind.Object && p.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                        sb.Append(t.GetString());
                }
            }
            if (root.TryGetProperty("usageMetadata", out var um) && um.ValueKind == JsonValueKind.Object)
            {
                if (um.TryGetProperty("promptTokenCount", out var pt) && pt.TryGetInt32(out var pv)) inTok = pv;
                if (um.TryGetProperty("candidatesTokenCount", out var ctEl) && ctEl.TryGetInt32(out var cv)) outTok = cv;
            }
            var cost = ComputeModelActualCostUsd(target.ModelDoc, inTok, outTok, isEmbedding: false);
            return new ModelInvokeOutcome(true, res.HttpStatus, res.ElapsedMs, res.ElapsedMs,
                inTok, outTok, cost, sb.ToString(), null, null, null, requestId);
        }
        catch (JsonException)
        {
            var cls = KeyLoopPolicy.ClassifyUpstreamFailure(res.HttpStatus, null, null, null, "bad-shape", forModelInvoke: true);
            return new ModelInvokeOutcome(false, res.HttpStatus, null, res.ElapsedMs, null, null, null, string.Empty,
                cls.FailureKind, cls.Reason, cls.Next, requestId);
        }
    }

    private async Task<ModelInvokeOutcome> InvokeOpenAiStreamingTestAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string preset,
        string userMessage,
        Func<string, Task> onDelta,
        int timeoutSeconds,
        CancellationToken ct)
    {
        if (target.TargetType == "exchange")
        {
            var exTransformer = target.ExchangeTransformerType?.ToLowerInvariant() ?? string.Empty;
            if (exTransformer is not ("" or "passthrough" or "openai" or "openai-compatible" or "claude"))
            {
                var exProbe = await VerifyExchangeAuthOnlyAsync(
                    client, enforcePublic, target.TenantId, correlationId, requestId,
                    target.TargetId, target.ProviderName, exTransformer, target.BaseUrl,
                    target.PlainApiKey, target.KeyFingerprint, target.ExchangeAuthScheme, target.UpstreamModelId, timeoutSeconds, ct);
                if (exProbe.AuthPassed)
                {
                    const string msg = "转接上游连接与鉴权探测通过";
                    await onDelta(msg);
                    return new ModelInvokeOutcome(true, exProbe.HttpStatus ?? 200, exProbe.ElapsedMs, exProbe.ElapsedMs,
                        null, null, 0m, msg, null, null, null, requestId);
                }
                return new ModelInvokeOutcome(false, exProbe.HttpStatus, null, exProbe.ElapsedMs,
                    null, null, null, string.Empty, exProbe.FailureKind, exProbe.Reason, exProbe.Next, requestId);
            }
        }

        var url = target.TargetType == "exchange"
            ? KeyLoopPolicy.ResolveExchangeInvokeUrl(target.BaseUrl, target.UpstreamModelId)
            : ResolveOpenAiEndpoint(target.BaseUrl, target.EndpointPath, "chat/completions");
        var includeStreamOptions = true;
        var useCompletionTokens = LooksLikeOpenAiReasoningModel(target.UpstreamModelId);
        var tokenParamFlipped = false;

        for (var attempt = 1; attempt <= 3; attempt++)
        {
            var payload = BuildOpenAiPresetBody(target.UpstreamModelId, preset, userMessage, stream: true, includeStreamOptions, useCompletionTokens);

            var startedAt = DateTime.UtcNow;
            var sw = Stopwatch.StartNew();
            int? httpStatus = null;
            string? contentType = null;
            string? failureStage = null;
            long? firstTokenMs = null;
            int? inTok = null;
            int? outTok = null;
            var textBuilder = new StringBuilder();
            var toolCallAnnounced = new HashSet<string>(StringComparer.Ordinal);
            byte[]? errorBytes = null;
            Dictionary<string, string> safeHeaders = new(StringComparer.OrdinalIgnoreCase);
            const int MaxRetainedSseLines = 512;
            string? streamErrMsg = null;
            string? inStreamErrCode = null;
            string? inStreamErrType = null;
            string? streamFinishReason = null;
            var sawStreamTermination = false;
            var hitSseReadLimit = false;
            var totalSseBytes = 0;
            var parsedSseFrames = 0;
            var invalidSseFrames = 0;
            var droppedOpenAiLines = 0;
            var rawSseHeadLines = new List<string>();
            var rawSseTailLines = new Queue<string>();

            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            linkedCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));

            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Post, url)
                {
                    Content = new StringContent(payload, Encoding.UTF8, "application/json"),
                };
                if (target.TargetType == "exchange")
                    ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme, target.PlainApiKey);
                else
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.PlainApiKey);
                req.Options.Set(EnforcePublicTargetKey, enforcePublic);

                using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token);
                httpStatus = (int)resp.StatusCode;
                contentType = resp.Content.Headers.ContentType?.MediaType;
                safeHeaders = UpstreamEvidenceRedactor.RedactHeaders(resp, target.PlainApiKey);

                if (!resp.IsSuccessStatusCode)
                {
                    errorBytes = await ReadBoundedBytesAsync(resp, MaxInvokeBodyBytes, linkedCts.Token);
                    sw.Stop();
                    var errSnap = UpstreamEvidenceRedactor.BuildResponseSnapshot(errorBytes, contentType, target.PlainApiKey, expectedOperation: "openai.chat.stream");
                    var cls = KeyLoopPolicy.ClassifyUpstreamFailure(httpStatus, errSnap.UpstreamErrorCode, errSnap.UpstreamErrorType, errSnap.RedactedUpstreamReason, null, forModelInvoke: true);
                    await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, attempt, target.TargetType, target.TargetId,
                        target.ProviderName, "openai.chat.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                        startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, errSnap, cls.FailureKind, cls.ShortText, cls.Next);

                    // 按上游实际拒绝的参数精确降级：仅拒绝 stream_options 时不翻转 token 参数名，避免二次 400
                    if (attempt < 3 && httpStatus == 400)
                    {
                        var (shouldRetry, nextStreamOpt, nextCompletionTokens, didFlipToken) =
                            KeyLoopPolicy.AdaptOpenAiStreamingRetryParameters(
                                includeStreamOptions,
                                useCompletionTokens,
                                canFlipTokenParam: !tokenParamFlipped,
                                errSnap.RedactedUpstreamReason);
                        if (shouldRetry)
                        {
                            includeStreamOptions = nextStreamOpt;
                            useCompletionTokens = nextCompletionTokens;
                            if (didFlipToken) tokenParamFlipped = true;
                            continue;
                        }
                    }

                    return new ModelInvokeOutcome(false, httpStatus, null, sw.ElapsedMilliseconds, null, null, null, string.Empty,
                        cls.FailureKind, cls.Reason, cls.Next, requestId);
                }

                // 若上游虽然收到了 stream:true 却直接回了 application/json 非流式响应，兼容解析
                if (contentType?.Contains("event-stream", StringComparison.OrdinalIgnoreCase) != true)
                {
                    var bodyBytes = await ReadBoundedBytesAsync(resp, MaxInvokeBodyBytes, linkedCts.Token);
                    sw.Stop();
                    var snap = UpstreamEvidenceRedactor.BuildResponseSnapshot(bodyBytes, contentType, target.PlainApiKey, expectedOperation: "openai.chat.invoke");
                    var parsed = ParseNonStreamingChatResult(target, new RawHttpAuditOutcome(true, httpStatus, sw.ElapsedMilliseconds, null, bodyBytes, snap), requestId, isClaude: false);
                    await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, attempt, target.TargetType, target.TargetId,
                        target.ProviderName, "openai.chat.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                        startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, snap,
                        parsed.Passed ? null : parsed.FailureKind,
                        parsed.Passed ? "成功（非流式返回）" : (parsed.Reason ?? "响应解析未通过"),
                        parsed.Passed ? null : parsed.Next);
                    if (parsed.Passed && parsed.Text.Length > 0)
                        await onDelta(parsed.Text);
                    return parsed;
                }

                const int MaxSseLineBytes = 128 * 1024;
                const int MaxRetainedTextChars = 32_768;
                await using var stream = await resp.Content.ReadAsStreamAsync(linkedCts.Token);

                await foreach (var (line, limitExceeded) in KeyLoopPolicy.ReadBoundedSseLinesAsync(stream, MaxSseLineBytes, MaxInvokeBodyBytes, linkedCts.Token))
                {
                    if (limitExceeded)
                    {
                        hitSseReadLimit = true;
                        streamErrMsg = "上游流式响应单行或累计字节数超出安全上限，已中止读取。";
                        linkedCts.Cancel();
                        resp.Dispose();
                        break;
                    }
                    if (line is null) break;
                    totalSseBytes += Encoding.UTF8.GetByteCount(line) + 1;
                    if (line.Length > 0)
                    {
                        if (rawSseHeadLines.Count < MaxRetainedSseLines / 2)
                        {
                            rawSseHeadLines.Add(line);
                        }
                        else
                        {
                            if (rawSseTailLines.Count >= MaxRetainedSseLines / 2)
                            {
                                rawSseTailLines.Dequeue();
                                droppedOpenAiLines++;
                            }
                            rawSseTailLines.Enqueue(line);
                        }
                    }
                    if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                    var chunk = line[5..].Trim();
                    if (chunk.Length == 0) continue;
                    if (chunk == "[DONE]")
                    {
                        sawStreamTermination = true;
                        break;
                    }

                    try
                    {
                        using var doc = JsonDocument.Parse(chunk);
                        parsedSseFrames++;
                        var root = doc.RootElement;
                        if (root.TryGetProperty("error", out var errObj) && errObj.ValueKind != JsonValueKind.Null)
                        {
                            if (errObj.ValueKind == JsonValueKind.Object)
                            {
                                if (errObj.TryGetProperty("code", out var ec) && ec.ValueKind is JsonValueKind.String or JsonValueKind.Number)
                                    inStreamErrCode = ec.ToString();
                                if (errObj.TryGetProperty("type", out var et) && et.ValueKind == JsonValueKind.String)
                                    inStreamErrType = et.GetString();
                                streamErrMsg = errObj.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String
                                    ? m.GetString()
                                    : errObj.ToString();
                            }
                            else
                            {
                                streamErrMsg = errObj.ToString();
                            }
                            break;
                        }

                        if (root.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
                        {
                            if (u.TryGetProperty("prompt_tokens", out var pt) && pt.TryGetInt32(out var pv)) inTok = pv;
                            if (u.TryGetProperty("completion_tokens", out var ctEl) && ctEl.TryGetInt32(out var cv)) outTok = cv;
                        }

                        if (root.TryGetProperty("choices", out var choices) && choices.ValueKind == JsonValueKind.Array && choices.GetArrayLength() > 0)
                        {
                            var c0 = choices[0];
                            if (c0.TryGetProperty("finish_reason", out var fr)
                                && fr.ValueKind == JsonValueKind.String
                                && !string.IsNullOrEmpty(fr.GetString()))
                            {
                                streamFinishReason = fr.GetString();
                                sawStreamTermination = true;
                            }
                            if (c0.TryGetProperty("delta", out var delta) && delta.ValueKind == JsonValueKind.Object)
                            {
                                string? piece = null;
                                if (delta.TryGetProperty("content", out var dc) && dc.ValueKind == JsonValueKind.String)
                                    piece = dc.GetString();
                                else if (delta.TryGetProperty("reasoning_content", out var rc) && rc.ValueKind == JsonValueKind.String)
                                    piece = rc.GetString();

                                if (!string.IsNullOrEmpty(piece))
                                {
                                    firstTokenMs ??= sw.ElapsedMilliseconds;
                                    AppendCapped(textBuilder, piece, MaxRetainedTextChars);
                                    await onDelta(piece);
                                }

                                if (delta.TryGetProperty("tool_calls", out var tcs) && tcs.ValueKind == JsonValueKind.Array)
                                {
                                    foreach (var tc in tcs.EnumerateArray())
                                    {
                                        if (tc.ValueKind != JsonValueKind.Object) continue;
                                        if (tc.TryGetProperty("function", out var fn) && fn.ValueKind == JsonValueKind.Object)
                                        {
                                            if (fn.TryGetProperty("name", out var fnName) && fnName.ValueKind == JsonValueKind.String)
                                            {
                                                var nameStr = fnName.GetString();
                                                if (!string.IsNullOrEmpty(nameStr) && toolCallAnnounced.Add(nameStr))
                                                {
                                                    var callHeader = textBuilder.Length > 0 ? $"\n[工具调用 {nameStr}] " : $"[工具调用 {nameStr}] ";
                                                    firstTokenMs ??= sw.ElapsedMilliseconds;
                                                    AppendCapped(textBuilder, callHeader, MaxRetainedTextChars);
                                                    await onDelta(callHeader);
                                                }
                                            }
                                            if (fn.TryGetProperty("arguments", out var fnArgs) && fnArgs.ValueKind == JsonValueKind.String)
                                            {
                                                var argPiece = fnArgs.GetString();
                                                if (!string.IsNullOrEmpty(argPiece))
                                                {
                                                    firstTokenMs ??= sw.ElapsedMilliseconds;
                                                    AppendCapped(textBuilder, argPiece, MaxRetainedTextChars);
                                                    await onDelta(argPiece);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    catch (JsonException)
                    {
                        invalidSseFrames++;
                    }
                }

                sw.Stop();
                if (streamErrMsg is null && !sawStreamTermination)
                {
                    streamErrMsg = "上游流式响应在收到结束标记前提前中断。";
                }
                var streamSnap = UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
                    rawSseHeadLines,
                    totalSseBytes,
                    hitSseReadLimit,
                    parsedSseFrames,
                    invalidSseFrames,
                    sawStreamTermination,
                    streamFinishReason,
                    textBuilder.Length,
                    inTok,
                    outTok,
                    inStreamErrCode,
                    inStreamErrType,
                    streamErrMsg,
                    target.PlainApiKey,
                    tailRawLines: rawSseTailLines.ToList(),
                    omittedMiddleLines: droppedOpenAiLines);

                if (streamErrMsg is not null)
                {
                    var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, inStreamErrCode, inStreamErrType, streamErrMsg, "stream-error", forModelInvoke: true);
                    await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, attempt, target.TargetType, target.TargetId,
                        target.ProviderName, "openai.chat.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                        startedAt, sw.ElapsedMilliseconds, true, "stream-error", httpStatus, contentType, safeHeaders, streamSnap, cls.FailureKind, cls.ShortText, cls.Next);
                    return new ModelInvokeOutcome(false, httpStatus, firstTokenMs, sw.ElapsedMilliseconds, inTok, outTok, null,
                        textBuilder.ToString(), cls.FailureKind, cls.Reason, cls.Next, requestId);
                }

                await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, attempt, target.TargetType, target.TargetId,
                    target.ProviderName, "openai.chat.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                    startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, streamSnap, null, "流式响应完成", null);

                var cost = ComputeModelActualCostUsd(target.ModelDoc, inTok, outTok, isEmbedding: false);
                return new ModelInvokeOutcome(true, httpStatus, firstTokenMs ?? sw.ElapsedMilliseconds, sw.ElapsedMilliseconds,
                    inTok, outTok, cost, textBuilder.ToString(), null, null, null, requestId);
            }
            catch (OperationCanceledException)
            {
                sw.Stop();
                failureStage = ct.IsCancellationRequested ? "cancelled" : "timeout";
            }
            catch (Exception)
            {
                sw.Stop();
                failureStage = "connection";
            }

            var failCls = KeyLoopPolicy.ClassifyUpstreamFailure(httpStatus, inStreamErrCode, inStreamErrType, streamErrMsg, failureStage, forModelInvoke: true);
            var hasPartialOpenAiSse = contentType?.Contains("event-stream", StringComparison.OrdinalIgnoreCase) == true
                && (totalSseBytes > 0 || rawSseHeadLines.Count > 0 || textBuilder.Length > 0);
            var failSnap = hasPartialOpenAiSse
                ? UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
                    rawSseHeadLines,
                    totalSseBytes,
                    hitSseReadLimit,
                    parsedSseFrames,
                    invalidSseFrames,
                    sawStreamTermination,
                    streamFinishReason,
                    textBuilder.Length,
                    inTok,
                    outTok,
                    inStreamErrCode,
                    inStreamErrType,
                    streamErrMsg ?? $"流式响应读取异常中断（{failureStage ?? "exception"}）：{failCls.ShortText}",
                    target.PlainApiKey,
                    tailRawLines: rawSseTailLines.ToList(),
                    omittedMiddleLines: droppedOpenAiLines)
                : UpstreamEvidenceRedactor.BuildResponseSnapshot(null, contentType, target.PlainApiKey, expectedOperation: "openai.chat.stream");
            await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, attempt, target.TargetType, target.TargetId,
                target.ProviderName, "openai.chat.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                startedAt, sw.ElapsedMilliseconds, httpStatus.HasValue, failureStage, httpStatus, contentType, safeHeaders, failSnap, failCls.FailureKind, failCls.ShortText, failCls.Next);
            return new ModelInvokeOutcome(false, httpStatus, firstTokenMs, sw.ElapsedMilliseconds, inTok, outTok, null,
                textBuilder.ToString(), failCls.FailureKind, failCls.Reason, failCls.Next, requestId);
        }

        return new ModelInvokeOutcome(false, 400, null, 0, null, null, null, string.Empty, "BAD_REQUEST", "请求参数未能被上游接受。", "请核对型号协议设置。", requestId);
    }

    private async Task<ModelInvokeOutcome> InvokeClaudeStreamingTestAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string preset,
        string userMessage,
        Func<string, Task> onDelta,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var url = target.TargetType == "exchange"
            ? KeyLoopPolicy.ResolveExchangeInvokeUrl(target.BaseUrl, target.UpstreamModelId)
            : (string.IsNullOrWhiteSpace(target.EndpointPath)
                ? $"{StripTrailingV1(target.BaseUrl)}/v1/messages"
                : CombineBaseAndPath(StripTrailingV1(target.BaseUrl), target.EndpointPath));
        var payload = BuildClaudePresetBody(target.UpstreamModelId, preset, userMessage, stream: true);

        var startedAt = DateTime.UtcNow;
        var sw = Stopwatch.StartNew();
        int? httpStatus = null;
        string? contentType = null;
        string? failureStage = null;
        long? firstTokenMs = null;
        int? inTok = null;
        int? outTok = null;
        var textBuilder = new StringBuilder();
        Dictionary<string, string> safeHeaders = new(StringComparer.OrdinalIgnoreCase);
        const int MaxRetainedSseLines = 512;
        string? streamErr = null;
        string? claudeErrCode = null;
        string? claudeErrType = null;
        string? claudeStopReason = null;
        var sawClaudeTermination = false;
        var hitClaudeReadLimit = false;
        var totalClaudeSseBytes = 0;
        var parsedClaudeFrames = 0;
        var invalidClaudeFrames = 0;
        var droppedClaudeLines = 0;
        var rawClaudeHeadLines = new List<string>();
        var rawClaudeTailLines = new Queue<string>();

        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        linkedCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));

        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json"),
            };
            if (target.TargetType == "exchange" && !string.IsNullOrWhiteSpace(target.ExchangeAuthScheme))
                ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme, target.PlainApiKey);
            else
                req.Headers.TryAddWithoutValidation("x-api-key", target.PlainApiKey);
            req.Headers.TryAddWithoutValidation("anthropic-version", "2023-06-01");
            req.Options.Set(EnforcePublicTargetKey, enforcePublic);

            using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token);
            httpStatus = (int)resp.StatusCode;
            contentType = resp.Content.Headers.ContentType?.MediaType;
            safeHeaders = UpstreamEvidenceRedactor.RedactHeaders(resp, target.PlainApiKey);

            if (!resp.IsSuccessStatusCode)
            {
                var errBytes = await ReadBoundedBytesAsync(resp, MaxInvokeBodyBytes, linkedCts.Token);
                sw.Stop();
                var errSnap = UpstreamEvidenceRedactor.BuildResponseSnapshot(errBytes, contentType, target.PlainApiKey, expectedOperation: "claude.messages.stream");
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(httpStatus, errSnap.UpstreamErrorCode, errSnap.UpstreamErrorType, errSnap.RedactedUpstreamReason, null, forModelInvoke: true);
                await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, 1, target.TargetType, target.TargetId,
                    target.ProviderName, "claude.messages.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                    startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, errSnap, cls.FailureKind, cls.ShortText, cls.Next);
                return new ModelInvokeOutcome(false, httpStatus, null, sw.ElapsedMilliseconds, null, null, null, string.Empty,
                    cls.FailureKind, cls.Reason, cls.Next, requestId);
            }

            // 若 Claude 兼容上游收到 stream:true 却返回了普通 JSON 响应，按非流式响应解析，不误判为空流成功
            if (contentType?.Contains("event-stream", StringComparison.OrdinalIgnoreCase) != true)
            {
                var bodyBytes = await ReadBoundedBytesAsync(resp, MaxInvokeBodyBytes, linkedCts.Token);
                sw.Stop();
                var nonStreamSnap = UpstreamEvidenceRedactor.BuildResponseSnapshot(bodyBytes, contentType, target.PlainApiKey, expectedOperation: "claude.messages.invoke");
                var parsed = ParseNonStreamingChatResult(target, new RawHttpAuditOutcome(true, httpStatus, sw.ElapsedMilliseconds, null, bodyBytes, nonStreamSnap), requestId, isClaude: true);
                await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, 1, target.TargetType, target.TargetId,
                    target.ProviderName, "claude.messages.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                    startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, nonStreamSnap,
                    parsed.Passed ? null : parsed.FailureKind,
                    parsed.Passed ? "成功（非流式返回）" : (parsed.Reason ?? "响应解析未通过"),
                    parsed.Passed ? null : parsed.Next);
                if (parsed.Passed && parsed.Text.Length > 0)
                    await onDelta(parsed.Text);
                return parsed;
            }

            const int MaxSseLineBytes = 128 * 1024;
            const int MaxRetainedTextChars = 32_768;
            await using var stream = await resp.Content.ReadAsStreamAsync(linkedCts.Token);

            await foreach (var (line, limitExceeded) in KeyLoopPolicy.ReadBoundedSseLinesAsync(stream, MaxSseLineBytes, MaxInvokeBodyBytes, linkedCts.Token))
            {
                if (limitExceeded)
                {
                    hitClaudeReadLimit = true;
                    streamErr = "上游流式响应单行或累计字节数超出安全上限，已中止读取。";
                    linkedCts.Cancel();
                    resp.Dispose();
                    break;
                }
                if (line is null) break;
                totalClaudeSseBytes += Encoding.UTF8.GetByteCount(line) + 1;
                if (line.Length > 0)
                {
                    if (rawClaudeHeadLines.Count < MaxRetainedSseLines / 2)
                    {
                        rawClaudeHeadLines.Add(line);
                    }
                    else
                    {
                        if (rawClaudeTailLines.Count >= MaxRetainedSseLines / 2)
                        {
                            rawClaudeTailLines.Dequeue();
                            droppedClaudeLines++;
                        }
                        rawClaudeTailLines.Enqueue(line);
                    }
                }
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                var chunk = line[5..].Trim();
                if (chunk.Length == 0) continue;
                if (chunk == "[DONE]")
                {
                    sawClaudeTermination = true;
                    break;
                }

                try
                {
                    using var doc = JsonDocument.Parse(chunk);
                    parsedClaudeFrames++;
                    var root = doc.RootElement;
                    var type = root.TryGetProperty("type", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : null;
                    if (type == "error")
                    {
                        if (root.TryGetProperty("error", out var eObj) && eObj.ValueKind == JsonValueKind.Object)
                        {
                            if (eObj.TryGetProperty("code", out var ec) && ec.ValueKind is JsonValueKind.String or JsonValueKind.Number)
                                claudeErrCode = ec.ToString();
                            if (eObj.TryGetProperty("type", out var et) && et.ValueKind == JsonValueKind.String)
                                claudeErrType = et.GetString();
                            streamErr = eObj.TryGetProperty("message", out var em) && em.ValueKind == JsonValueKind.String
                                ? em.GetString()
                                : "上游流式返回错误";
                        }
                        else
                        {
                            streamErr = "上游流式返回错误";
                        }
                        break;
                    }
                    if (type == "message_stop")
                    {
                        sawClaudeTermination = true;
                    }
                    if (type == "message_start" && root.TryGetProperty("message", out var msgObj) && msgObj.TryGetProperty("usage", out var u1))
                    {
                        if (u1.TryGetProperty("input_tokens", out var it) && it.TryGetInt32(out var iv)) inTok = iv;
                        if (u1.TryGetProperty("output_tokens", out var ot) && ot.TryGetInt32(out var ov)) outTok = ov;
                    }
                    else if (type == "message_delta")
                    {
                        if (root.TryGetProperty("usage", out var u2)
                            && u2.TryGetProperty("output_tokens", out var ot) && ot.TryGetInt32(out var ov))
                        {
                            outTok = ov;
                        }
                        if (root.TryGetProperty("delta", out var md) && md.ValueKind == JsonValueKind.Object
                            && md.TryGetProperty("stop_reason", out var sr) && sr.ValueKind == JsonValueKind.String
                            && !string.IsNullOrEmpty(sr.GetString()))
                        {
                            claudeStopReason = sr.GetString();
                            sawClaudeTermination = true;
                        }
                    }
                    else if (type == "content_block_start" && root.TryGetProperty("content_block", out var cb)
                             && cb.TryGetProperty("type", out var cbt) && cbt.GetString() == "tool_use"
                             && cb.TryGetProperty("name", out var toolName))
                    {
                        var header = $"[工具调用 {toolName.GetString()}] ";
                        firstTokenMs ??= sw.ElapsedMilliseconds;
                        AppendCapped(textBuilder, header, MaxRetainedTextChars);
                        await onDelta(header);
                    }
                    else if (type == "content_block_delta" && root.TryGetProperty("delta", out var delta))
                    {
                        string? piece = null;
                        if (delta.TryGetProperty("text", out var txt) && txt.ValueKind == JsonValueKind.String)
                            piece = txt.GetString();
                        else if (delta.TryGetProperty("partial_json", out var pj) && pj.ValueKind == JsonValueKind.String)
                            piece = pj.GetString();

                        if (!string.IsNullOrEmpty(piece))
                        {
                            firstTokenMs ??= sw.ElapsedMilliseconds;
                            AppendCapped(textBuilder, piece, MaxRetainedTextChars);
                            await onDelta(piece);
                        }
                    }
                }
                catch (JsonException)
                {
                    invalidClaudeFrames++;
                }
            }

            sw.Stop();
            if (streamErr is null && !sawClaudeTermination)
            {
                streamErr = "上游流式响应在收到结束标记前提前中断。";
            }
            var snap = UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
                rawClaudeHeadLines,
                totalClaudeSseBytes,
                hitClaudeReadLimit,
                parsedClaudeFrames,
                invalidClaudeFrames,
                sawClaudeTermination,
                claudeStopReason,
                textBuilder.Length,
                inTok,
                outTok,
                claudeErrCode,
                claudeErrType,
                streamErr,
                target.PlainApiKey,
                tailRawLines: rawClaudeTailLines.ToList(),
                omittedMiddleLines: droppedClaudeLines);

            if (streamErr is not null)
            {
                var cls = KeyLoopPolicy.ClassifyUpstreamFailure(null, claudeErrCode, claudeErrType, streamErr, "stream-error", forModelInvoke: true);
                await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, 1, target.TargetType, target.TargetId,
                    target.ProviderName, "claude.messages.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                    startedAt, sw.ElapsedMilliseconds, true, "stream-error", httpStatus, contentType, safeHeaders, snap, cls.FailureKind, cls.ShortText, cls.Next);
                return new ModelInvokeOutcome(false, httpStatus, firstTokenMs, sw.ElapsedMilliseconds, inTok, outTok, null,
                    textBuilder.ToString(), cls.FailureKind, cls.Reason, cls.Next, requestId);
            }

            await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, 1, target.TargetType, target.TargetId,
                target.ProviderName, "claude.messages.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
                startedAt, sw.ElapsedMilliseconds, true, null, httpStatus, contentType, safeHeaders, snap, null, "流式响应完成", null);

            var cost = ComputeModelActualCostUsd(target.ModelDoc, inTok, outTok, isEmbedding: false);
            return new ModelInvokeOutcome(true, httpStatus, firstTokenMs ?? sw.ElapsedMilliseconds, sw.ElapsedMilliseconds,
                inTok, outTok, cost, textBuilder.ToString(), null, null, null, requestId);
        }
        catch (OperationCanceledException)
        {
            sw.Stop();
            failureStage = ct.IsCancellationRequested ? "cancelled" : "timeout";
        }
        catch (Exception)
        {
            sw.Stop();
            failureStage = "connection";
        }

        var failCls = KeyLoopPolicy.ClassifyUpstreamFailure(httpStatus, claudeErrCode, claudeErrType, streamErr, failureStage, forModelInvoke: true);
        var hasPartialClaudeSse = contentType?.Contains("event-stream", StringComparison.OrdinalIgnoreCase) == true
            && (totalClaudeSseBytes > 0 || rawClaudeHeadLines.Count > 0 || textBuilder.Length > 0);
        var failSnap = hasPartialClaudeSse
            ? UpstreamEvidenceRedactor.BuildSseResponseSnapshot(
                rawClaudeHeadLines,
                totalClaudeSseBytes,
                hitClaudeReadLimit,
                parsedClaudeFrames,
                invalidClaudeFrames,
                sawClaudeTermination,
                claudeStopReason,
                textBuilder.Length,
                inTok,
                outTok,
                claudeErrCode,
                claudeErrType,
                streamErr ?? $"流式响应读取异常中断（{failureStage ?? "exception"}）：{failCls.ShortText}",
                target.PlainApiKey,
                tailRawLines: rawClaudeTailLines.ToList(),
                omittedMiddleLines: droppedClaudeLines)
            : UpstreamEvidenceRedactor.BuildResponseSnapshot(null, contentType, target.PlainApiKey, expectedOperation: "claude.messages.stream");
        await SaveEvidenceDocumentAsync(target.TenantId, correlationId, requestId, 1, target.TargetType, target.TargetId,
            target.ProviderName, "claude.messages.stream", "POST", url, target.PlainApiKey, target.KeyFingerprint,
            startedAt, sw.ElapsedMilliseconds, httpStatus.HasValue, failureStage, httpStatus, contentType, safeHeaders, failSnap, failCls.FailureKind, failCls.ShortText, failCls.Next);
        return new ModelInvokeOutcome(false, httpStatus, firstTokenMs, sw.ElapsedMilliseconds, inTok, outTok, null,
            textBuilder.ToString(), failCls.FailureKind, failCls.Reason, failCls.Next, requestId);
    }

    private async Task<ModelInvokeOutcome> InvokeGeminiModelTestAsync(
        HttpClient client,
        bool enforcePublic,
        ResolvedInvokeTarget target,
        string correlationId,
        string requestId,
        string preset,
        string userMessage,
        Func<string, Task> onDelta,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var url = KeyLoopPolicy.ResolveExchangeInvokeUrl(target.BaseUrl, target.UpstreamModelId);
        var parts = new JsonArray { new JsonObject { ["text"] = userMessage } };
        if (preset == "vision")
        {
            parts.Add(new JsonObject
            {
                ["inlineData"] = new JsonObject { ["mimeType"] = "image/png", ["data"] = TinyTestPngBase64 },
            });
        }
        var geminiObj = new JsonObject
        {
            ["contents"] = new JsonArray { new JsonObject { ["role"] = "user", ["parts"] = parts } },
            ["generationConfig"] = new JsonObject { ["maxOutputTokens"] = preset == "minimal" ? 32 : 256 },
        };
        if (preset == "tools")
        {
            geminiObj["tools"] = new JsonArray
            {
                new JsonObject
                {
                    ["functionDeclarations"] = new JsonArray
                    {
                        new JsonObject
                        {
                            ["name"] = "get_weather",
                            ["description"] = "查询指定城市今天的天气",
                            ["parameters"] = new JsonObject
                            {
                                ["type"] = "OBJECT",
                                ["properties"] = new JsonObject { ["city"] = new JsonObject { ["type"] = "STRING" } },
                                ["required"] = new JsonArray("city"),
                            },
                        },
                    },
                },
            };
        }

        var res = await SendAndAuditAsync(
            client, enforcePublic, target.TenantId, correlationId, requestId, attempt: 1,
            target.TargetType, target.TargetId, target.ProviderName, operation: "gemini.generateContent",
            method: HttpMethod.Post, url: url,
            configureHeaders: req => ApplyExchangeAuthHeader(req, target.ExchangeAuthScheme ?? "x-goog-api-key", target.PlainApiKey),
            jsonBody: geminiObj.ToJsonString(), plainKey: target.PlainApiKey, keyFingerprint: target.KeyFingerprint,
            maxBytes: MaxInvokeBodyBytes, timeoutSeconds: timeoutSeconds, ct: ct);

        var parsed = await FinalizeAndReconcileEvidenceAsync(res, ParseGeminiInvokeResult(target, res, requestId), target.PlainApiKey);
        if (parsed.Passed && parsed.Text.Length > 0)
            await onDelta(parsed.Text);
        return parsed;
    }

    private static void AppendCapped(StringBuilder sb, string piece, int maxChars)
    {
        if (string.IsNullOrEmpty(piece) || sb.Length >= maxChars)
        {
            return;
        }
        var remaining = maxChars - sb.Length;
        if (piece.Length <= remaining)
        {
            sb.Append(piece);
        }
        else
        {
            sb.Append(piece.AsSpan(0, remaining));
        }
    }

    private sealed record RawHttpAuditOutcome(
        bool ReceivedResponse,
        int? HttpStatus,
        long ElapsedMs,
        string? FailureStage,
        byte[] BodyBytes,
        RedactedSnapshotResult Snapshot,
        string? EvidenceId = null);

    private async Task<RawHttpAuditOutcome> SendAndAuditAsync(
        HttpClient client,
        bool enforcePublic,
        string tenantId,
        string correlationId,
        string requestId,
        int attempt,
        string targetType,
        string targetId,
        string serviceName,
        string operation,
        HttpMethod method,
        string url,
        Action<HttpRequestMessage> configureHeaders,
        string? jsonBody,
        string plainKey,
        string keyFingerprint,
        int maxBytes,
        int timeoutSeconds,
        CancellationToken ct)
    {
        var startedAt = DateTime.UtcNow;
        var sw = Stopwatch.StartNew();
        int? httpStatus = null;
        string? contentType = null;
        string? failureStage = null;
        var preTruncated = false;
        var bodyBytes = Array.Empty<byte>();
        var safeHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        linkedCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));

        try
        {
            using var req = new HttpRequestMessage(method, url);
            configureHeaders(req);
            if (jsonBody is not null)
            {
                req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            }
            req.Options.Set(EnforcePublicTargetKey, enforcePublic);

            using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token);
            httpStatus = (int)resp.StatusCode;
            contentType = resp.Content.Headers.ContentType?.MediaType;
            safeHeaders = UpstreamEvidenceRedactor.RedactHeaders(resp, plainKey);
            (bodyBytes, preTruncated) = await ReadBoundedBytesWithFlagAsync(resp, maxBytes, linkedCts.Token);
            sw.Stop();
        }
        catch (OperationCanceledException)
        {
            sw.Stop();
            failureStage = ct.IsCancellationRequested ? "cancelled" : "timeout";
        }
        catch (Exception)
        {
            sw.Stop();
            failureStage = "connection";
        }

        var snapshot = httpStatus.HasValue
            ? UpstreamEvidenceRedactor.BuildResponseSnapshot(bodyBytes, contentType, plainKey,
                KeyLoopConstants.EvidenceSnapshotMaxBytes, preTruncated, operation)
            : new RedactedSnapshotResult(false, null, 0, false, "no-response-received", null, null, null,
                new Dictionary<string, string>(StringComparer.Ordinal));

        string? failureKind = null;
        var conclusion = "上游调用成功";
        string? nextStep = null;
        var initialFailure = KeyLoopPolicy.EvaluateInitialEvidenceFailure(httpStatus, failureStage, operation, snapshot);
        if (initialFailure is not null)
        {
            failureKind = initialFailure.FailureKind;
            conclusion = initialFailure.ShortText;
            nextStep = initialFailure.Next;
        }

        var evidenceId = await SaveEvidenceDocumentAsync(
            tenantId, correlationId, requestId, attempt, targetType, targetId,
            serviceName, operation, method.Method, url, plainKey, keyFingerprint,
            startedAt, sw.ElapsedMilliseconds, httpStatus.HasValue, failureStage,
            httpStatus, contentType, safeHeaders, snapshot, failureKind, conclusion, nextStep);

        return new RawHttpAuditOutcome(httpStatus.HasValue, httpStatus, sw.ElapsedMilliseconds, failureStage, bodyBytes, snapshot, evidenceId);
    }

    private async Task<ModelInvokeOutcome> FinalizeAndReconcileEvidenceAsync(
        RawHttpAuditOutcome raw,
        ModelInvokeOutcome outcome,
        string? plainKey)
    {
        if (!outcome.Passed && !string.IsNullOrEmpty(raw.EvidenceId) && raw.HttpStatus is >= 200 and < 300)
        {
            try
            {
                var safeConclusion = UpstreamEvidenceRedactor.RedactFreeText(outcome.Reason ?? "上游业务响应未通过校验", plainKey, 240);
                var safeNext = outcome.Next is null ? BsonNull.Value : (BsonValue)UpstreamEvidenceRedactor.RedactFreeText(outcome.Next, plainKey, 240);
                await EvidenceCollection.UpdateOneAsync(
                    Builders<BsonDocument>.Filter.Eq("_id", raw.EvidenceId),
                    Builders<BsonDocument>.Update
                        .Set("FailureKind", (BsonValue?)outcome.FailureKind ?? "UPSTREAM_REJECTED")
                        .Set("LocalConclusion", safeConclusion)
                        .Set("RecoveryNextStep", safeNext),
                    cancellationToken: CancellationToken.None);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[KeyLoop] 回填 2xx 业务失败证据结论失败 evidenceId={EvidenceId}", raw.EvidenceId);
            }
        }
        return outcome;
    }

    private async Task<string?> SaveEvidenceDocumentAsync(
        string tenantId,
        string correlationId,
        string requestId,
        int attempt,
        string targetType,
        string targetId,
        string serviceName,
        string operation,
        string method,
        string rawUrl,
        string plainKey,
        string keyFingerprint,
        DateTime startedAt,
        long elapsedMs,
        bool receivedResponse,
        string? failureStage,
        int? httpStatus,
        string? contentType,
        Dictionary<string, string> safeHeaders,
        RedactedSnapshotResult snapshot,
        string? failureKind,
        string localConclusion,
        string? recoveryNextStep)
    {
        try
        {
            var now = DateTime.UtcNow;
            var upstreamReqId = safeHeaders.GetValueOrDefault("x-request-id")
                ?? safeHeaders.GetValueOrDefault("request-id")
                ?? safeHeaders.GetValueOrDefault("openai-request-id")
                ?? safeHeaders.GetValueOrDefault("anthropic-request-id");

            var headersDoc = new BsonDocument();
            foreach (var kv in safeHeaders)
                headersDoc[kv.Key] = kv.Value;

            var fieldsDoc = new BsonDocument();
            foreach (var kv in snapshot.FieldStates)
                fieldsDoc[kv.Key] = kv.Value;

            var buildVer = _config["CDS_COMMIT_SHA"] ?? _config["GIT_COMMIT"] ?? typeof(UpstreamTestInvoker).Assembly.GetName().Version?.ToString() ?? "local";

            var evidenceId = Guid.NewGuid().ToString("N");
            var doc = new BsonDocument
            {
                { "_id", evidenceId },
                { "TenantId", tenantId },
                { "Application", "llmgw" },
                { "CorrelationId", correlationId },
                { "RequestId", requestId },
                { "TargetType", targetType },
                { "TargetId", targetId },
                { "Service", UpstreamEvidenceRedactor.RedactFreeText(serviceName, plainKey, 128) },
                { "Operation", operation },
                { "Attempt", attempt },
                { "Method", method },
                { "RedactedUrl", UpstreamEvidenceRedactor.RedactUrl(rawUrl, plainKey) },
                { "KeyFingerprint", string.IsNullOrEmpty(keyFingerprint) ? BsonNull.Value : keyFingerprint },
                { "StartedAt", startedAt },
                { "EndedAt", now },
                { "ElapsedMs", elapsedMs },
                { "ReceivedResponse", receivedResponse },
                { "FailureStage", (BsonValue?)failureStage ?? BsonNull.Value },
                { "HttpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
                { "ContentType", contentType is null ? BsonNull.Value : UpstreamEvidenceRedactor.RedactFreeText(contentType, plainKey, 96) },
                { "UpstreamRequestId", upstreamReqId is null ? BsonNull.Value : upstreamReqId },
                { "UpstreamErrorCode", (BsonValue?)snapshot.UpstreamErrorCode ?? BsonNull.Value },
                { "UpstreamErrorType", (BsonValue?)snapshot.UpstreamErrorType ?? BsonNull.Value },
                { "RedactedUpstreamReason", (BsonValue?)snapshot.RedactedUpstreamReason ?? BsonNull.Value },
                { "SafeHeaders", headersDoc },
                { "BodySnapshot", (BsonValue?)snapshot.BodySnapshot ?? BsonNull.Value },
                { "OriginalBytes", snapshot.OriginalBytes },
                { "Truncated", snapshot.Truncated },
                { "TruncateReason", (BsonValue?)snapshot.TruncateReason ?? BsonNull.Value },
                { "ParseSucceeded", snapshot.ParseSucceeded },
                { "FieldStates", fieldsDoc },
                { "FailureKind", (BsonValue?)failureKind ?? BsonNull.Value },
                { "LocalConclusion", UpstreamEvidenceRedactor.RedactFreeText(localConclusion, plainKey, 240) },
                { "RecoveryNextStep", recoveryNextStep is null ? BsonNull.Value : UpstreamEvidenceRedactor.RedactFreeText(recoveryNextStep, plainKey, 240) },
                { "EvidenceByteLimit", KeyLoopConstants.EvidenceSnapshotMaxBytes },
                { "BuildVersion", UpstreamEvidenceRedactor.RedactFreeText(buildVer, plainKey, 64) },
                { "InstanceId", UpstreamEvidenceRedactor.RedactFreeText(Environment.MachineName, plainKey, 64) },
                { "CreatedAt", now },
                { "ExpiresAt", now.AddDays(KeyLoopConstants.RetentionDays) },
            };

            await EvidenceCollection.InsertOneAsync(doc, cancellationToken: CancellationToken.None);
            return evidenceId;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[KeyLoop] 写入第三方上游脱敏证据失败 correlationId={CorrelationId} requestId={RequestId}", correlationId, requestId);
            return null;
        }
    }

    private async Task WriteProbeRequestLogAsync(
        ResolvedInvokeTarget target,
        ModelInvokeOutcome outcome,
        string requestPurpose,
        string promptText,
        bool isStreaming)
    {
        try
        {
            var endedAt = DateTime.UtcNow;
            var startedAt = endedAt.AddMilliseconds(-Math.Max(0, outcome.ElapsedMs));
            var firstByteAt = outcome.FirstTokenMs.HasValue
                ? startedAt.AddMilliseconds(Math.Max(0, outcome.FirstTokenMs.Value))
                : (DateTime?)null;

            var inputPrice = target.ModelDoc?.AsNullableDecimal("InputPricePerMillion");
            var outputPrice = target.ModelDoc?.AsNullableDecimal("OutputPricePerMillion");
            var pricePerCall = target.ModelDoc?.AsNullableDecimal("PricePerCall");
            var priceCurrency = PricingPolicy.NormalizeCurrency(target.ModelDoc?.AsNullableString("PriceCurrency"));
            var costStatus = outcome.CostUsd.HasValue
                ? "priced"
                : (outcome.InputTokens is null && outcome.OutputTokens is null ? "no_usage" : "unpriced");

            var safeQuestion = UpstreamEvidenceRedactor.RedactFreeText(promptText, target.PlainApiKey, 2000);
            var safeAnswer = UpstreamEvidenceRedactor.RedactFreeText(outcome.Text, target.PlainApiKey, 4000);
            var safeError = outcome.Passed ? null : UpstreamEvidenceRedactor.RedactFreeText(outcome.Reason, target.PlainApiKey, 500);

            var appCallerCode = requestPurpose == KeyLoopConstants.PurposeModelTest
                ? "llmgw.console.model-test::chat"
                : "llmgw.console.key-verification::chat";
            var appCallerTitle = requestPurpose == KeyLoopConstants.PurposeModelTest ? "型号测试" : "密钥验证";

            var logDoc = new BsonDocument
            {
                { "_id", Guid.NewGuid().ToString("N") },
                { "TenantId", target.TenantId },
                { "RequestId", outcome.RequestId },
                { "RequestType", "chat" },
                { "Operation", "probe" },
                { "IsHealthProbe", true },
                { "RequestPurpose", requestPurpose },
                { "AppCallerCode", appCallerCode },
                { "AppCallerCodeDisplayName", appCallerTitle },
                { "AppCallerTitle", appCallerTitle },
                { "SourceSystem", "console" },
                { "IngressProtocol", "gw-native" },
                { "GatewayTransport", target.LogicalModelId is not null ? "admin-probe" : "direct" },
                { "Provider", target.ProviderName },
                { "PlatformId", (BsonValue?)target.PlatformId ?? BsonNull.Value },
                { "PlatformName", target.ProviderName },
                { "Model", target.UpstreamModelId },
                { "ExpectedModel", target.LogicalModelPublicId ?? target.UpstreamModelId },
                { "LogicalModelId", (BsonValue?)target.LogicalModelId ?? BsonNull.Value },
                { "LogicalModelPublicId", (BsonValue?)target.LogicalModelPublicId ?? BsonNull.Value },
                { "OfferingId", (BsonValue?)target.OfferingId ?? BsonNull.Value },
                { "OfferingTargetKind", (BsonValue?)target.OfferingTargetKind ?? BsonNull.Value },
                { "Protocol", target.Protocol },
                { "IsStreaming", isStreaming },
                { "RequestBodyRedacted", new JsonObject { ["model"] = target.UpstreamModelId, ["purpose"] = requestPurpose }.ToJsonString() },
                { "QuestionText", safeQuestion },
                { "AnswerText", string.IsNullOrEmpty(safeAnswer) ? BsonNull.Value : safeAnswer },
                { "InputTokens", (BsonValue?)outcome.InputTokens ?? BsonNull.Value },
                { "OutputTokens", (BsonValue?)outcome.OutputTokens ?? BsonNull.Value },
                { "TokenUsageSource", outcome.InputTokens.HasValue || outcome.OutputTokens.HasValue ? "reported" : "missing" },
                { "InputPricePerMillion", inputPrice.HasValue ? new BsonDecimal128(inputPrice.Value) : BsonNull.Value },
                { "OutputPricePerMillion", outputPrice.HasValue ? new BsonDecimal128(outputPrice.Value) : BsonNull.Value },
                { "PricePerCall", pricePerCall.HasValue ? new BsonDecimal128(pricePerCall.Value) : BsonNull.Value },
                { "PriceCurrency", (BsonValue?)priceCurrency ?? BsonNull.Value },
                { "EstimatedCost", outcome.CostUsd.HasValue ? new BsonDecimal128(outcome.CostUsd.Value) : BsonNull.Value },
                { "EstimatedCostCurrency", outcome.CostUsd.HasValue ? "USD" : BsonNull.Value },
                { "EstimatedCostUsd", outcome.CostUsd.HasValue ? new BsonDecimal128(outcome.CostUsd.Value) : BsonNull.Value },
                { "CostStatus", costStatus },
                { "StatusCode", (BsonValue?)outcome.HttpStatus ?? BsonNull.Value },
                { "Status", outcome.Passed ? "succeeded" : "failed" },
                { "Error", (BsonValue?)safeError ?? BsonNull.Value },
                { "StartedAt", startedAt },
                { "FirstByteAt", firstByteAt.HasValue ? firstByteAt.Value : BsonNull.Value },
                { "EndedAt", endedAt },
                { "DurationMs", outcome.ElapsedMs },
            };

            await LogsCollection.InsertOneAsync(logDoc, cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[KeyLoop] 写入测试请求日志失败 requestId={RequestId}", outcome.RequestId);
        }
    }

    private static decimal? ComputeModelActualCostUsd(BsonDocument? modelDoc, int? inputTokens, int? outputTokens, bool isEmbedding)
    {
        if (modelDoc is null) return null;
        var inPrice = modelDoc.AsNullableDecimal("InputPricePerMillion");
        var outPrice = modelDoc.AsNullableDecimal("OutputPricePerMillion");
        var perCall = modelDoc.AsNullableDecimal("PricePerCall");
        var currency = PricingPolicy.NormalizeCurrency(modelDoc.AsNullableString("PriceCurrency"));

        if (isEmbedding && perCall is null && inPrice is >= 0 && string.Equals(currency, PricingPolicy.BillingCurrency, StringComparison.Ordinal))
        {
            return Math.Round(Math.Max(0, inputTokens ?? 0) * inPrice.Value / 1_000_000m, 6, MidpointRounding.AwayFromZero);
        }

        if (!PricingPolicy.IsBillable(inPrice, outPrice, perCall, currency))
            return null;

        if (perCall is not null)
            return Math.Round(Math.Max(0m, perCall.Value), 6, MidpointRounding.AwayFromZero);

        if (inputTokens is null && outputTokens is null)
            return null;

        var total = (Math.Max(0, inputTokens ?? 0) * inPrice!.Value + Math.Max(0, outputTokens ?? 0) * outPrice!.Value) / 1_000_000m;
        return Math.Round(Math.Max(0m, total), 6, MidpointRounding.AwayFromZero);
    }

    public static string NormalizeProtocol(string? raw)
    {
        var val = (raw ?? string.Empty).Trim().ToLowerInvariant();
        if (val is "anthropic" or "claude" or "claude-compatible" or "claude-messages") return "claude";
        if (val.Contains("gemini-native", StringComparison.Ordinal)) return "gemini-native";
        return "openai";
    }

    private static string StripTrailingV1(string baseUrl)
    {
        var clean = (baseUrl ?? string.Empty).Trim().TrimEnd('/');
        if (clean.EndsWith("/v1", StringComparison.OrdinalIgnoreCase))
            clean = clean[..^3];
        return clean;
    }

    private static string CombineBaseAndPath(string baseUrl, string path)
    {
        if (Uri.TryCreate(path, UriKind.Absolute, out _)) return path;
        return $"{baseUrl.TrimEnd('/')}/{path.TrimStart('/')}";
    }

    private static string ResolveOpenAiEndpoint(string apiUrl, string? endpointPath, string defaultSuffix)
    {
        var baseUrl = (apiUrl ?? string.Empty).Trim().TrimEnd('/');
        if (!string.IsNullOrWhiteSpace(endpointPath))
        {
            var p = endpointPath.Trim();
            if (Uri.TryCreate(p, UriKind.Absolute, out _)) return p;
            var hasVer = Regex.IsMatch(baseUrl, ProviderPresets.VersionSuffixPattern, RegexOptions.IgnoreCase);
            var cleanPath = p.TrimStart('/');
            if (hasVer && cleanPath.StartsWith("v1/", StringComparison.OrdinalIgnoreCase))
                cleanPath = cleanPath[3..];
            return $"{baseUrl}/{cleanPath}";
        }

        var hasVersion = Regex.IsMatch(baseUrl, ProviderPresets.VersionSuffixPattern, RegexOptions.IgnoreCase);
        return hasVersion ? $"{baseUrl}/{defaultSuffix}" : $"{baseUrl}/v1/{defaultSuffix}";
    }

    private static bool LooksLikeOpenAiReasoningModel(string modelId)
    {
        var id = (modelId ?? string.Empty).Trim().ToLowerInvariant();
        var tail = id.Contains('/') ? id[(id.LastIndexOf('/') + 1)..] : id;
        return tail.StartsWith("o1", StringComparison.Ordinal)
            || tail.StartsWith("o3", StringComparison.Ordinal)
            || tail.StartsWith("o4", StringComparison.Ordinal)
            || tail.StartsWith("gpt-5", StringComparison.Ordinal);
    }

    private static string BuildOpenAiMinimalBody(string modelId, string prompt, int maxTokens, bool useCompletionTokens)
    {
        var obj = new JsonObject
        {
            ["model"] = modelId,
            ["stream"] = false,
            ["messages"] = new JsonArray
            {
                new JsonObject { ["role"] = "user", ["content"] = prompt },
            },
        };
        obj[useCompletionTokens ? "max_completion_tokens" : "max_tokens"] = maxTokens;
        return obj.ToJsonString();
    }

    private static string BuildOpenAiPresetBody(
        string modelId,
        string preset,
        string userMessage,
        bool stream,
        bool includeStreamOptions,
        bool useCompletionTokens)
    {
        var maxTok = preset switch
        {
            "minimal" => 48,
            "tools" => 128,
            "vision" => 160,
            "stream" => 256,
            _ => 512,
        };

        JsonNode userContent = preset == "vision"
            ? new JsonArray
            {
                new JsonObject { ["type"] = "text", ["text"] = userMessage },
                new JsonObject
                {
                    ["type"] = "image_url",
                    ["image_url"] = new JsonObject { ["url"] = $"data:image/png;base64,{TinyTestPngBase64}" },
                },
            }
            : JsonValue.Create(userMessage)!;

        var obj = new JsonObject
        {
            ["model"] = modelId,
            ["stream"] = stream,
            ["messages"] = new JsonArray
            {
                new JsonObject { ["role"] = "user", ["content"] = userContent },
            },
        };
        obj[useCompletionTokens ? "max_completion_tokens" : "max_tokens"] = maxTok;

        if (stream && includeStreamOptions)
        {
            obj["stream_options"] = new JsonObject { ["include_usage"] = true };
        }

        if (preset == "tools")
        {
            obj["tools"] = new JsonArray
            {
                new JsonObject
                {
                    ["type"] = "function",
                    ["function"] = new JsonObject
                    {
                        ["name"] = "get_weather",
                        ["description"] = "查询指定城市今天的天气状况",
                        ["parameters"] = new JsonObject
                        {
                            ["type"] = "object",
                            ["properties"] = new JsonObject
                            {
                                ["city"] = new JsonObject { ["type"] = "string", ["description"] = "城市名称" },
                            },
                            ["required"] = new JsonArray("city"),
                        },
                    },
                },
            };
        }

        return obj.ToJsonString();
    }

    private static string BuildClaudePresetBody(string modelId, string preset, string userMessage, bool stream)
    {
        var maxTok = preset switch
        {
            "minimal" => 48,
            "tools" => 160,
            "vision" => 160,
            "stream" => 256,
            _ => 512,
        };

        JsonNode contentNode = preset == "vision"
            ? new JsonArray
            {
                new JsonObject
                {
                    ["type"] = "image",
                    ["source"] = new JsonObject
                    {
                        ["type"] = "base64",
                        ["media_type"] = "image/png",
                        ["data"] = TinyTestPngBase64,
                    },
                },
                new JsonObject { ["type"] = "text", ["text"] = userMessage },
            }
            : JsonValue.Create(userMessage)!;

        var obj = new JsonObject
        {
            ["model"] = modelId,
            ["max_tokens"] = maxTok,
            ["stream"] = stream,
            ["messages"] = new JsonArray
            {
                new JsonObject { ["role"] = "user", ["content"] = contentNode },
            },
        };

        if (preset == "tools")
        {
            obj["tools"] = new JsonArray
            {
                new JsonObject
                {
                    ["name"] = "get_weather",
                    ["description"] = "查询指定城市今天的天气状况",
                    ["input_schema"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["properties"] = new JsonObject
                        {
                            ["city"] = new JsonObject { ["type"] = "string", ["description"] = "城市名称" },
                        },
                        ["required"] = new JsonArray("city"),
                    },
                },
            };
        }

        return obj.ToJsonString();
    }

    private static void ApplyExchangeAuthHeader(HttpRequestMessage req, string? authScheme, string plainKey)
    {
        if (string.IsNullOrWhiteSpace(plainKey)) return;
        var scheme = (authScheme ?? "Bearer").Trim();
        if (scheme.Equals("x-api-key", StringComparison.OrdinalIgnoreCase))
        {
            req.Headers.TryAddWithoutValidation("x-api-key", plainKey);
        }
        else if (scheme.Equals("x-goog-api-key", StringComparison.OrdinalIgnoreCase))
        {
            req.Headers.TryAddWithoutValidation("x-goog-api-key", plainKey);
        }
        else if (scheme.Equals("Key", StringComparison.OrdinalIgnoreCase))
        {
            req.Headers.TryAddWithoutValidation("Authorization", $"Key {plainKey}");
        }
        else if (scheme.Equals("Api-Key", StringComparison.OrdinalIgnoreCase) || scheme.Equals("api-key", StringComparison.OrdinalIgnoreCase))
        {
            req.Headers.TryAddWithoutValidation("api-key", plainKey);
        }
        else
        {
            req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {plainKey}");
        }
    }

    private static HashSet<string>? TryParseModelIds(byte[] bodyBytes, out bool hasBusinessError)
    {
        hasBusinessError = false;
        if (bodyBytes.Length == 0) return null;
        try
        {
            using var doc = JsonDocument.Parse(bodyBytes);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (root.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null)
            {
                hasBusinessError = true;
                return null;
            }
            if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array)
                return null;

            var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in data.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.Object
                    && item.TryGetProperty("id", out var idEl)
                    && idEl.ValueKind == JsonValueKind.String
                    && idEl.GetString() is { Length: > 0 } id)
                {
                    set.Add(id.Trim());
                }
            }
            return set;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool HasValidGeminiModelsPayload(byte[]? bodyBytes)
    {
        if (bodyBytes is not { Length: > 0 }) return false;
        try
        {
            using var doc = JsonDocument.Parse(bodyBytes);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return false;
            if (root.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null) return false;
            return root.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static bool HasValidJsonObjectWithoutError(byte[]? bodyBytes)
    {
        if (bodyBytes is not { Length: > 0 }) return false;
        try
        {
            using var doc = JsonDocument.Parse(bodyBytes);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return false;
            if (root.TryGetProperty("error", out var err) && err.ValueKind != JsonValueKind.Null) return false;
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static bool HasValidOpenAiChoicePayload(JsonElement choiceObj)
    {
        if (choiceObj.ValueKind != JsonValueKind.Object) return false;
        if (choiceObj.TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.Object)
        {
            return msg.TryGetProperty("content", out _)
                || msg.TryGetProperty("tool_calls", out _)
                || msg.TryGetProperty("function_call", out _)
                || msg.TryGetProperty("reasoning_content", out _)
                || msg.TryGetProperty("audio", out _);
        }
        return choiceObj.TryGetProperty("text", out var txt) && txt.ValueKind == JsonValueKind.String;
    }

    private static async Task<byte[]> ReadBoundedBytesAsync(HttpResponseMessage resp, int maxBytes, CancellationToken ct)
    {
        var (bytes, _) = await ReadBoundedBytesWithFlagAsync(resp, maxBytes, ct);
        return bytes;
    }

    private static async Task<(byte[] Bytes, bool Truncated)> ReadBoundedBytesWithFlagAsync(
        HttpResponseMessage resp,
        int maxBytes,
        CancellationToken ct)
    {
        await using var stream = await resp.Content.ReadAsStreamAsync(ct);
        var buffer = new byte[8192];
        using var ms = new MemoryStream();
        var truncated = false;
        int read;
        while ((read = await stream.ReadAsync(buffer, ct)) > 0)
        {
            var remaining = maxBytes - (int)ms.Length;
            if (remaining <= 0)
            {
                truncated = true;
                break;
            }
            var toCopy = Math.Min(read, remaining);
            ms.Write(buffer, 0, toCopy);
            if (toCopy < read)
            {
                truncated = true;
                break;
            }
        }
        return (ms.ToArray(), truncated);
    }
}
