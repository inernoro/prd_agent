using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using MongoDB.Bson;
using MongoDB.Bson.Serialization.Attributes;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;

namespace PrdAgent.Infrastructure.LlmGateway;

[BsonIgnoreExtraElements]
public sealed class GatewayBarkSettingsDoc
{
    public const string CollectionName = "llmgw_bark_settings";
    public const string DeliveriesCollectionName = "llmgw_bark_deliveries";
    public const string CooldownsCollectionName = "llmgw_bark_cooldowns";
    public const string DefaultServerUrl = "https://api.day.app";
    public const string DefaultGroup = "MAP System-LLMGW";

    public string Id { get; set; } = string.Empty; // tenantId
    public string TenantId { get; set; } = string.Empty;
    public bool Enabled { get; set; }
    public string ServerUrl { get; set; } = DefaultServerUrl;
    public string Group { get; set; } = DefaultGroup;
    public string? ConsoleBaseUrl { get; set; }
    public bool NotifyOnPocketSwitch { get; set; } = true;
    public bool NotifyOnUpstreamFailover { get; set; } = true;
    public bool NotifyOnAllUnavailable { get; set; } = true;
    public bool NotifyOnRefillRecovered { get; set; } = true;
    public int CooldownMinutes { get; set; } = 5;
    public List<GatewayBarkDeviceDoc> Devices { get; set; } = new();
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

[BsonIgnoreExtraElements]
public sealed class GatewayBarkDeviceDoc
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Name { get; set; } = string.Empty;
    public string BarkKeyEncrypted { get; set; } = string.Empty;
    public string KeyFingerprint { get; set; } = string.Empty;
    public bool Enabled { get; set; } = true;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// 网关运行时 Bark 告警推送与第三方响应脱敏审计持久化（满足 AGENTS.md §12 与 llm-gateway.md 规则 #7）。
/// 所有推送均带超时与异常兜底，任何失败绝不影响数据面模型请求。
/// </summary>
public sealed class GatewayBarkAlertService
{
    private static readonly Regex SecretTokenRegex = new(
        @"(sk-[A-Za-z0-9_\-]{8,}|Bearer\s+[A-Za-z0-9._\-]{8,}|""device_key""\s*:\s*""[^""]+"")",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly HttpClient PinnedBarkHttpClient = new(CreatePinnedBarkHandler(), disposeHandler: false)
    {
        Timeout = TimeSpan.FromSeconds(10),
    };

    private static SocketsHttpHandler CreatePinnedBarkHandler() => new()
    {
        AllowAutoRedirect = false,
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        ConnectCallback = async (context, ct) =>
        {
            var addresses = IPAddress.TryParse(context.DnsEndPoint.Host, out var literal)
                ? [literal]
                : await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, ct);
            if (addresses.Length == 0 || addresses.Any(ip => !SafeOutboundAddressPolicy.IsPublicAddress(ip)))
                throw new InvalidOperationException("Bark 出站连接被拒绝：目标域名解析包含内网或保留 IP。");

            Exception? lastError = null;
            foreach (var address in addresses)
            {
                var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try
                {
                    await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), ct);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch (Exception ex)
                {
                    lastError = ex;
                    socket.Dispose();
                }
            }
            throw lastError ?? new SocketException((int)SocketError.HostUnreachable);
        },
    };

    private readonly LlmGatewayDataContext _gatewayDb;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly IConfiguration _config;
    private readonly ISafeOutboundUrlValidator? _urlValidator;
    private readonly ILogger<GatewayBarkAlertService> _logger;

    public GatewayBarkAlertService(
        LlmGatewayDataContext gatewayDb,
        IHttpClientFactory httpClientFactory,
        IConfiguration config,
        ILogger<GatewayBarkAlertService> logger,
        ISafeOutboundUrlValidator? urlValidator = null)
    {
        _gatewayDb = gatewayDb;
        _httpClientFactory = httpClientFactory;
        _config = config;
        _logger = logger;
        _urlValidator = urlValidator;
    }

    public void QueuePocketSwitchAlert(
        string tenantId,
        string platformName,
        string pocketGroupName,
        int fromSlot,
        int? toSlot,
        string? nextRefillText,
        string? correlationId = null)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                if (toSlot.HasValue)
                {
                    var title = $"[启用 {toSlot.Value} 号口袋] {platformName} · {pocketGroupName}";
                    var body = $"{fromSlot} 号口袋额度已用尽，当次请求已无感改走 {toSlot.Value} 号口袋（调用方 0 报错）"
                               + (string.IsNullOrWhiteSpace(nextRefillText) ? "。" : $"；{fromSlot} 号将于 {nextRefillText} 自动探测归位。");
                    await TrySendEventAsync(
                        tenantId,
                        triggerKind: "pocket_switch",
                        dedupKey: $"pocket-switch:{tenantId}:{platformName}:{pocketGroupName}:{fromSlot}->{toSlot.Value}",
                        title: title,
                        body: body,
                        level: "timeSensitive",
                        continuousCall: false,
                        deepLinkPath: "/platforms",
                        correlationId: correlationId ?? Guid.NewGuid().ToString("N"));
                }
                else
                {
                    var title = $"[口袋组全空] {platformName} · {pocketGroupName}";
                    var body = $"{pocketGroupName} 内配置的额度口袋已全部耗尽，将由模型池内其他上游接管，请财务尽快核对充值。";
                    await TrySendEventAsync(
                        tenantId,
                        triggerKind: "pocket_switch",
                        dedupKey: $"pocket-empty:{tenantId}:{platformName}:{pocketGroupName}",
                        title: title,
                        body: body,
                        level: "timeSensitive",
                        continuousCall: false,
                        deepLinkPath: "/platforms",
                        correlationId: correlationId ?? Guid.NewGuid().ToString("N"));
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[GatewayBarkAlert] 异步发送口袋切换 Bark 通知失败（不阻断数据面）");
            }
        });
    }

    public void QueueUpstreamFailoverAlert(
        string tenantId,
        string? poolPublicId,
        string fromProvider,
        string toProvider,
        int statusCode,
        string? correlationId = null)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                var poolLabel = string.IsNullOrWhiteSpace(poolPublicId) ? "当前模型池" : poolPublicId;
                var title = $"[上游自动切换] {poolLabel}：{fromProvider} -> {toProvider}";
                var body = $"{fromProvider} 返回 HTTP {statusCode}，模型池已在当次请求内自动切至 {toProvider} 承接，调用方无感。";
                await TrySendEventAsync(
                    tenantId,
                    triggerKind: "upstream_failover",
                    dedupKey: $"upstream-failover:{tenantId}:{poolLabel}:{fromProvider}->{toProvider}",
                    title: title,
                    body: body,
                    level: "timeSensitive",
                    continuousCall: false,
                    deepLinkPath: "/logical-models",
                    correlationId: correlationId ?? Guid.NewGuid().ToString("N"));
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[GatewayBarkAlert] 异步发送上游切换 Bark 通知失败（不阻断数据面）");
            }
        });
    }

    public void QueuePoolAllUnavailableAlert(
        string tenantId,
        string? poolPublicId,
        string? appCallerCode,
        int statusCode,
        string? reason,
        string? correlationId = null)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                var poolLabel = string.IsNullOrWhiteSpace(poolPublicId) ? "模型池" : poolPublicId;
                var title = $"[紧急告警 · 全不可用] 模型池 {poolLabel} 无可用线路";
                var safeReason = RedactText(reason, 120);
                var body = $"模型池 {poolLabel} 内所有上游均不可用（最后状态 HTTP {statusCode}），调用方 {appCallerCode ?? "-"} 请求受阻。{(string.IsNullOrWhiteSpace(safeReason) ? "" : "原因：" + safeReason)}";
                await TrySendEventAsync(
                    tenantId,
                    triggerKind: "pool_all_unavailable",
                    dedupKey: $"pool-all-down:{tenantId}:{poolLabel}",
                    title: title,
                    body: body,
                    level: "critical",
                    continuousCall: true,
                    deepLinkPath: "/logical-models",
                    correlationId: correlationId ?? Guid.NewGuid().ToString("N"));
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[GatewayBarkAlert] 异步发送全不可用 Bark 强告警失败（不阻断数据面）");
            }
        });
    }

    private async Task TrySendEventAsync(
        string tenantId,
        string triggerKind,
        string dedupKey,
        string title,
        string body,
        string level,
        bool continuousCall,
        string deepLinkPath,
        string correlationId)
    {
        var db = _gatewayDb.Context.Database;
        var settingsCol = db.GetCollection<GatewayBarkSettingsDoc>(GatewayBarkSettingsDoc.CollectionName);
        var settings = await settingsCol.Find(Builders<GatewayBarkSettingsDoc>.Filter.Eq(x => x.TenantId, tenantId))
            .FirstOrDefaultAsync();
        if (settings is null || !settings.Enabled)
            return;

        var ruleEnabled = triggerKind switch
        {
            "pocket_switch" => settings.NotifyOnPocketSwitch,
            "upstream_failover" => settings.NotifyOnUpstreamFailover,
            "pool_all_unavailable" => settings.NotifyOnAllUnavailable,
            "refill_recovered" => settings.NotifyOnRefillRecovered,
            _ => true,
        };
        if (!ruleEnabled) return;

        var enabledDevices = (settings.Devices ?? []).Where(d => d.Enabled && !string.IsNullOrWhiteSpace(d.BarkKeyEncrypted)).ToList();
        if (enabledDevices.Count == 0) return;

        if (!await TryAcquireCooldownAsync(db, tenantId, dedupKey, Math.Clamp(settings.CooldownMinutes, 1, 120)))
            return;

        var serverUrl = string.IsNullOrWhiteSpace(settings.ServerUrl)
            ? GatewayBarkSettingsDoc.DefaultServerUrl
            : settings.ServerUrl.Trim().TrimEnd('/');
        if (!IsSafeBarkServerUrl(serverUrl))
        {
            _logger.LogWarning("[GatewayBarkAlert] Bark ServerUrl 未通过出站安全校验: {Url}", serverUrl);
            return;
        }

        var pushEndpoint = $"{serverUrl}/push";
        if (_urlValidator is not null)
        {
            try
            {
                await _urlValidator.EnsureSafeHttpUrlAsync(pushEndpoint, "bark-push");
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[GatewayBarkAlert] Bark 出站地址被安全策略拦截");
                return;
            }
        }

        string? actionUrl = null;
        if (!string.IsNullOrWhiteSpace(settings.ConsoleBaseUrl))
            actionUrl = settings.ConsoleBaseUrl.Trim().TrimEnd('/') + deepLinkPath;

        foreach (var device in enabledDevices)
        {
            var plainKey = ApiKeyCryptoKeyRing.DecryptPlainOrNull(device.BarkKeyEncrypted, _config);
            if (string.IsNullOrWhiteSpace(plainKey)) continue;
            await SendToSingleDeviceAndAuditAsync(
                db, tenantId, correlationId, triggerKind, pushEndpoint,
                string.IsNullOrWhiteSpace(settings.Group) ? GatewayBarkSettingsDoc.DefaultGroup : settings.Group.Trim(),
                device, plainKey, title, body, level, continuousCall, actionUrl);
        }
    }

    private static async Task<bool> TryAcquireCooldownAsync(
        IMongoDatabase db,
        string tenantId,
        string dedupKey,
        int cooldownMinutes)
    {
        var now = DateTime.UtcNow;
        var expiresAt = now.AddMinutes(cooldownMinutes);
        var col = db.GetCollection<BsonDocument>(GatewayBarkSettingsDoc.CooldownsCollectionName);
        var fb = Builders<BsonDocument>.Filter;
        try
        {
            var updated = await col.UpdateOneAsync(
                fb.And(
                    fb.Eq("_id", dedupKey),
                    fb.Or(fb.Lte("ExpiresAt", now), fb.Exists("ExpiresAt", false))),
                Builders<BsonDocument>.Update
                    .Set("TenantId", tenantId)
                    .Set("LastSentAt", now)
                    .Set("ExpiresAt", expiresAt),
                new UpdateOptions { IsUpsert = true });
            return updated.ModifiedCount > 0 || updated.UpsertedId is not null;
        }
        catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            return false;
        }
    }

    private async Task SendToSingleDeviceAndAuditAsync(
        IMongoDatabase db,
        string tenantId,
        string correlationId,
        string triggerKind,
        string pushEndpoint,
        string group,
        GatewayBarkDeviceDoc device,
        string plainBarkKey,
        string title,
        string body,
        string level,
        bool continuousCall,
        string? actionUrl)
    {
        var startedAt = DateTime.UtcNow;
        var sw = Stopwatch.StartNew();
        var receivedResponse = false;
        string? failureStage = null;
        int? httpStatus = null;
        string? contentType = null;
        int? upstreamCode = null;
        string? upstreamReason = null;
        string? bodySnapshot = null;
        var originalBytes = 0;
        var truncated = false;
        var parseSucceeded = false;
        var localConclusion = "pending";

        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            var payload = new Dictionary<string, object?>
            {
                ["device_key"] = plainBarkKey,
                ["title"] = title,
                ["body"] = body,
                ["group"] = group,
                ["level"] = level,
            };
            if (continuousCall)
            {
                payload["call"] = "1";
                payload["volume"] = 10;
            }
            if (!string.IsNullOrWhiteSpace(actionUrl))
                payload["url"] = actionUrl;

            using var req = new HttpRequestMessage(HttpMethod.Post, pushEndpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json"),
            };

            using var resp = await PinnedBarkHttpClient.SendAsync(req, cts.Token);
            receivedResponse = true;
            httpStatus = (int)resp.StatusCode;
            contentType = resp.Content.Headers.ContentType?.MediaType;
            var rawBytes = await resp.Content.ReadAsByteArrayAsync(cts.Token);
            originalBytes = rawBytes.Length;
            var rawText = Encoding.UTF8.GetString(rawBytes);
            bodySnapshot = RedactText(rawText.Replace(plainBarkKey, "[REDACTED_BARK_KEY]", StringComparison.Ordinal), 2048);
            truncated = rawText.Length > 2048;

            try
            {
                using var doc = JsonDocument.Parse(rawText);
                parseSucceeded = true;
                if (doc.RootElement.TryGetProperty("code", out var codeEl) && codeEl.TryGetInt32(out var c))
                    upstreamCode = c;
                if (doc.RootElement.TryGetProperty("message", out var msgEl) && msgEl.ValueKind == JsonValueKind.String)
                    upstreamReason = RedactText(msgEl.GetString()?.Replace(plainBarkKey, "[REDACTED_BARK_KEY]", StringComparison.Ordinal), 240);
            }
            catch (JsonException)
            {
                parseSucceeded = false;
            }

            var ok = resp.IsSuccessStatusCode && (upstreamCode is null or 200);
            localConclusion = ok ? "delivered" : $"bark_rejected_http_{httpStatus}_code_{upstreamCode?.ToString() ?? "na"}";
        }
        catch (Exception ex)
        {
            failureStage = receivedResponse ? "read_response" : "connect_or_timeout";
            localConclusion = $"transport_failed:{ex.GetType().Name}";
            upstreamReason = RedactText(ex.Message.Replace(plainBarkKey, "[REDACTED_BARK_KEY]", StringComparison.Ordinal), 240);
        }
        finally
        {
            sw.Stop();
            var endedAt = DateTime.UtcNow;
            try
            {
                var deliveries = db.GetCollection<BsonDocument>(GatewayBarkSettingsDoc.DeliveriesCollectionName);
                var auditDoc = new BsonDocument
                {
                    { "_id", Guid.NewGuid().ToString("N") },
                    { "TenantId", tenantId },
                    { "CorrelationId", correlationId },
                    { "Service", "bark" },
                    { "Operation", "push" },
                    { "TriggerKind", triggerKind },
                    { "Level", level },
                    { "ContinuousCall", continuousCall },
                    { "Title", RedactText(title, 160) ?? string.Empty },
                    { "DeviceId", device.Id },
                    { "DeviceName", device.Name },
                    { "DeviceKeyFingerprint", device.KeyFingerprint },
                    { "Method", "POST" },
                    { "RedactedUrl", RedactUrl(pushEndpoint) },
                    { "StartedAt", startedAt },
                    { "EndedAt", endedAt },
                    { "ElapsedMs", sw.ElapsedMilliseconds },
                    { "ReceivedResponse", receivedResponse },
                    { "FailureStage", (BsonValue?)failureStage ?? BsonNull.Value },
                    { "HttpStatus", httpStatus.HasValue ? new BsonInt32(httpStatus.Value) : BsonNull.Value },
                    { "ContentType", (BsonValue?)contentType ?? BsonNull.Value },
                    { "UpstreamCode", upstreamCode.HasValue ? new BsonInt32(upstreamCode.Value) : BsonNull.Value },
                    { "RedactedUpstreamReason", (BsonValue?)upstreamReason ?? BsonNull.Value },
                    { "BodySnapshot", (BsonValue?)bodySnapshot ?? BsonNull.Value },
                    { "OriginalBytes", originalBytes },
                    { "Truncated", truncated },
                    { "TruncateReason", truncated ? "max_2048_chars" : BsonNull.Value },
                    { "ParseSucceeded", parseSucceeded },
                    { "LocalConclusion", localConclusion },
                };
                await deliveries.InsertOneAsync(auditDoc);
            }
            catch (Exception auditEx)
            {
                _logger.LogWarning(auditEx, "[GatewayBarkAlert] Bark 审计记录写入失败 correlationId={CorrelationId}", correlationId);
            }
        }
    }

    internal static bool IsSafeBarkServerUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
        if (uri.IsLoopback || !string.IsNullOrEmpty(uri.UserInfo)) return false;
        if (IPAddress.TryParse(uri.Host, out var ip) && !SafeOutboundAddressPolicy.IsPublicAddress(ip))
            return false;
        return true;
    }

    private static string RedactUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return "[invalid-url]";
        return $"{uri.Scheme}://{uri.Authority}{uri.AbsolutePath}";
    }

    private static string? RedactText(string? input, int maxChars)
    {
        if (string.IsNullOrEmpty(input)) return input;
        var cleaned = SecretTokenRegex.Replace(input, "[REDACTED]");
        return cleaned.Length <= maxChars ? cleaned : cleaned[..maxChars] + "...[truncated]";
    }
}
