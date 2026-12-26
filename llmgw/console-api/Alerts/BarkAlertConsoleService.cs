using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.KeyLoop;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.Alerts;

public sealed class BarkAlertSettingsDto
{
    public bool Enabled { get; set; }
    public string ServerUrl { get; set; } = "https://api.day.app";
    public string Group { get; set; } = "MAP System-LLMGW";
    public string? ConsoleBaseUrl { get; set; }
    public bool NotifyOnPocketSwitch { get; set; } = true;
    public bool NotifyOnUpstreamFailover { get; set; } = true;
    public bool NotifyOnAllUnavailable { get; set; } = true;
    public bool NotifyOnRefillRecovered { get; set; } = true;
    public bool NotifyOnCallerAnomaly { get; set; } = true;
    public int AnomalyWindowMinutes { get; set; } = 10;
    public int AnomalyMinFailures { get; set; } = 5;
    public int AnomalyMinFailureRatePercent { get; set; } = 15;
    public int AnomalyCooldownMinutes { get; set; } = 30;
    public bool NotifyOnBusinessInputErrors { get; set; } = false;
    public int CooldownMinutes { get; set; } = 5;
    public List<BarkDeviceItemDto> Devices { get; set; } = new();
    public List<BarkDeliveryAuditDto> RecentDeliveries { get; set; } = new();
    public string? UpdatedAt { get; set; }
}

public sealed class BarkDeviceItemDto
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string KeyFingerprint { get; set; } = "";
    public bool Enabled { get; set; } = true;
    public string? CreatedAt { get; set; }
}

public sealed class BarkDeliveryAuditDto
{
    public string Id { get; set; } = "";
    public string CorrelationId { get; set; } = "";
    public string TriggerKind { get; set; } = "";
    public string Level { get; set; } = "";
    public bool ContinuousCall { get; set; }
    public string Title { get; set; } = "";
    public string DeviceId { get; set; } = "";
    public string DeviceName { get; set; } = "";
    public string DeviceKeyFingerprint { get; set; } = "";
    public string RedactedUrl { get; set; } = "";
    public int? HttpStatus { get; set; }
    public int? UpstreamCode { get; set; }
    public string? RedactedUpstreamReason { get; set; }
    public string? BodySnapshot { get; set; }
    public long ElapsedMs { get; set; }
    public string LocalConclusion { get; set; } = "";
    public string? StartedAt { get; set; }
}

public sealed class SaveBarkAlertSettingsRequestDto
{
    public bool Enabled { get; set; }
    public string? ServerUrl { get; set; }
    public string? Group { get; set; }
    public string? ConsoleBaseUrl { get; set; }
    public bool NotifyOnPocketSwitch { get; set; } = true;
    public bool NotifyOnUpstreamFailover { get; set; } = true;
    public bool NotifyOnAllUnavailable { get; set; } = true;
    public bool NotifyOnRefillRecovered { get; set; } = true;
    public bool? NotifyOnCallerAnomaly { get; set; }
    public int? AnomalyWindowMinutes { get; set; }
    public int? AnomalyMinFailures { get; set; }
    public int? AnomalyMinFailureRatePercent { get; set; }
    public int? AnomalyCooldownMinutes { get; set; }
    public bool? NotifyOnBusinessInputErrors { get; set; }
    public int? CooldownMinutes { get; set; }
    public List<SaveBarkDeviceInputDto>? Devices { get; set; }
}

public sealed class SaveBarkDeviceInputDto
{
    public string? Id { get; set; }
    public string? Name { get; set; }
    /// <summary>新建或替换设备 Key 时传入明文；留空表示保留原加密 Bark Key。</summary>
    public string? BarkKey { get; set; }
    public bool Enabled { get; set; } = true;
}

public sealed class TestBarkAlertRequestDto
{
    /// <summary>pocket_switch | all_unavailable | refill_recovered</summary>
    public string? Kind { get; set; }
    public string? DeviceId { get; set; }
}

public sealed class TestBarkAlertResultDto
{
    public int SentCount { get; set; }
    public int SucceededCount { get; set; }
    public string Summary { get; set; } = "";
    public List<BarkDeliveryAuditDto> Deliveries { get; set; } = new();
}

public sealed record BarkDrillPushOutcome(
    bool Ok,
    bool NotConfigured,
    long? ElapsedMs,
    string Detail);

/// <summary>
/// 控制台 Bark 手机告警配置、一键测试推送与第三方响应脱敏审计服务。
/// 与 serving 侧 GatewayBarkAlertService 读写同一套集合（llmgw_bark_settings / llmgw_bark_deliveries）。
/// </summary>
public sealed class BarkAlertConsoleService
{
    public const string SettingsCollectionName = "llmgw_bark_settings";
    public const string DeliveriesCollectionName = "llmgw_bark_deliveries";
    public const string DefaultServerUrl = "https://api.day.app";
    public const string DefaultGroup = "MAP System-LLMGW";

    private static readonly Regex SecretTokenRegex = new(
        @"(sk-[A-Za-z0-9_\-]{8,}|Bearer\s+[A-Za-z0-9._\-]{8,}|""device_key""\s*:\s*""[^""]+"")",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private readonly IMongoDatabase _gatewayDb;
    private readonly IConfiguration _config;
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly ILogger<BarkAlertConsoleService> _logger;

    public BarkAlertConsoleService(
        IMongoDatabase gatewayDb,
        IConfiguration config,
        IHttpClientFactory httpClientFactory,
        ILogger<BarkAlertConsoleService> logger)
    {
        _gatewayDb = gatewayDb;
        _config = config;
        _httpClientFactory = httpClientFactory;
        _logger = logger;
    }

    private IMongoCollection<BsonDocument> Settings => _gatewayDb.GetCollection<BsonDocument>(SettingsCollectionName);
    private IMongoCollection<BsonDocument> Deliveries => _gatewayDb.GetCollection<BsonDocument>(DeliveriesCollectionName);
    private IMongoCollection<BsonDocument> Audits => _gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits");

    public async Task<BarkAlertSettingsDto> GetSettingsAsync(HttpContext http, CancellationToken ct)
    {
        var tenantId = TenantAccess.GetRequired(http).TenantId;
        return await LoadSettingsDtoForTenantAsync(tenantId, ct);
    }

    public async Task<BarkAlertSettingsDto> SaveSettingsAsync(
        HttpContext http,
        SaveBarkAlertSettingsRequestDto? body,
        CancellationToken ct)
    {
        if (body is null)
            throw new KeyLoopException("INVALID_INPUT", "请求体不能为空。", 400);

        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var serverUrl = string.IsNullOrWhiteSpace(body.ServerUrl)
            ? DefaultServerUrl
            : body.ServerUrl.Trim().TrimEnd('/');

        await EnsureSafeBarkServerUrlAsync(serverUrl, ct);

        string? consoleBaseUrl = null;
        if (!string.IsNullOrWhiteSpace(body.ConsoleBaseUrl))
        {
            var trimmedBase = body.ConsoleBaseUrl.Trim().TrimEnd('/');
            if (!Uri.TryCreate(trimmedBase, UriKind.Absolute, out var baseUri)
                || (baseUri.Scheme != Uri.UriSchemeHttps && baseUri.Scheme != Uri.UriSchemeHttp))
            {
                throw new KeyLoopException("INVALID_CONSOLE_URL", "控制台跳转基址必须是合法的 http/https 地址。", 400);
            }
            consoleBaseUrl = trimmedBase;
        }

        var group = string.IsNullOrWhiteSpace(body.Group) ? DefaultGroup : body.Group.Trim();
        if (group.Length > 80)
            throw new KeyLoopException("INVALID_GROUP", "Bark 分组名称不能超过 80 个字符。", 400);

        var existingDoc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
        var cooldown = Math.Clamp(body.CooldownMinutes ?? existingDoc?.AsNullableInt("CooldownMinutes") ?? 5, 1, 120);
        var notifyOnCallerAnomaly = body.NotifyOnCallerAnomaly ?? existingDoc?.AsNullableBool("NotifyOnCallerAnomaly") ?? true;
        var anomalyWindowMinutes = Math.Clamp(body.AnomalyWindowMinutes ?? existingDoc?.AsNullableInt("AnomalyWindowMinutes") ?? 10, 5, 60);
        var anomalyMinFailures = Math.Clamp(body.AnomalyMinFailures ?? existingDoc?.AsNullableInt("AnomalyMinFailures") ?? 5, 3, 100);
        var anomalyMinFailureRate = Math.Clamp(body.AnomalyMinFailureRatePercent ?? existingDoc?.AsNullableInt("AnomalyMinFailureRatePercent") ?? 15, 5, 100);
        var anomalyCooldownMinutes = Math.Clamp(body.AnomalyCooldownMinutes ?? existingDoc?.AsNullableInt("AnomalyCooldownMinutes") ?? 30, 5, 240);
        var notifyOnBusinessInput = body.NotifyOnBusinessInputErrors ?? existingDoc?.AsNullableBool("NotifyOnBusinessInputErrors") ?? false;
        var existingDevicesById = new Dictionary<string, BsonDocument>(StringComparer.Ordinal);
        if (existingDoc is not null && existingDoc.TryGetValue("Devices", out var devVal) && devVal.IsBsonArray)
        {
            foreach (var item in devVal.AsBsonArray.Where(x => x.IsBsonDocument).Select(x => x.AsBsonDocument))
            {
                var did = item.GetStringOrEmpty("_id");
                if (string.IsNullOrEmpty(did)) did = item.GetStringOrEmpty("Id");
                if (!string.IsNullOrEmpty(did)) existingDevicesById[did] = item;
            }
        }

        var now = DateTime.UtcNow;
        var deviceDocs = new BsonArray();
        var inputDevices = body.Devices ?? new List<SaveBarkDeviceInputDto>();
        if (inputDevices.Count > 20)
            throw new KeyLoopException("TOO_MANY_DEVICES", "最多支持配置 20 台 Bark 接收设备。", 400);

        foreach (var input in inputDevices)
        {
            var deviceName = (input.Name ?? string.Empty).Trim();
            if (deviceName.Length is < 1 or > 60)
                throw new KeyLoopException("INVALID_DEVICE_NAME", "每台 Bark 设备请填写 1 到 60 字的备注名称（如「值班运维手机」）。", 400);

            var incomingId = (input.Id ?? string.Empty).Trim();
            var hasExisting = incomingId.Length > 0 && existingDevicesById.TryGetValue(incomingId, out var prevDev);
            var rawKey = ExtractCleanBarkDeviceKey(input.BarkKey);

            string encrypted;
            string fingerprint;
            DateTime createdAt;

            if (!string.IsNullOrWhiteSpace(rawKey))
            {
                try
                {
                    encrypted = GwApiKeyCrypto.Encrypt(rawKey, _config);
                }
                catch (InvalidOperationException ex)
                {
                    throw new KeyLoopException("API_KEY_CRYPTO_NOT_READY", ex.Message, 500);
                }
                fingerprint = KeyLoopPolicy.ComputeSafeFingerprint(rawKey) ?? "••••";
                createdAt = hasExisting
                    ? (existingDevicesById[incomingId].AsNullableUtcDateTime("CreatedAt") ?? now)
                    : now;
            }
            else if (hasExisting)
            {
                var prev = existingDevicesById[incomingId];
                encrypted = prev.GetStringOrEmpty("BarkKeyEncrypted");
                if (string.IsNullOrWhiteSpace(encrypted))
                    throw new KeyLoopException("BARK_KEY_REQUIRED", $"设备「{deviceName}」尚未保存 Bark Key，请粘贴设备推送码。", 400);
                fingerprint = prev.GetStringOrEmpty("KeyFingerprint");
                createdAt = prev.AsNullableUtcDateTime("CreatedAt") ?? now;
            }
            else
            {
                throw new KeyLoopException("BARK_KEY_REQUIRED", $"新增设备「{deviceName}」必须填写 Bark 推送 Key（打开手机 Bark App 即可复制）。", 400);
            }

            var finalId = hasExisting ? incomingId : "bark-dev-" + Guid.NewGuid().ToString("N")[..16];
            deviceDocs.Add(new BsonDocument
            {
                { "_id", finalId },
                { "Id", finalId },
                { "Name", deviceName },
                { "BarkKeyEncrypted", encrypted },
                { "KeyFingerprint", fingerprint },
                { "Enabled", input.Enabled },
                { "CreatedAt", createdAt },
            });
        }

        var doc = new BsonDocument
        {
            { "_id", tenantId },
            { "TenantId", tenantId },
            { "Enabled", body.Enabled },
            { "ServerUrl", serverUrl },
            { "Group", group },
            { "ConsoleBaseUrl", consoleBaseUrl is not null ? (BsonValue)consoleBaseUrl : BsonNull.Value },
            { "NotifyOnPocketSwitch", body.NotifyOnPocketSwitch },
            { "NotifyOnUpstreamFailover", body.NotifyOnUpstreamFailover },
            { "NotifyOnAllUnavailable", body.NotifyOnAllUnavailable },
            { "NotifyOnRefillRecovered", body.NotifyOnRefillRecovered },
            { "NotifyOnCallerAnomaly", notifyOnCallerAnomaly },
            { "AnomalyWindowMinutes", anomalyWindowMinutes },
            { "AnomalyMinFailures", anomalyMinFailures },
            { "AnomalyMinFailureRatePercent", anomalyMinFailureRate },
            { "AnomalyCooldownMinutes", anomalyCooldownMinutes },
            { "NotifyOnBusinessInputErrors", notifyOnBusinessInput },
            { "CooldownMinutes", cooldown },
            { "Devices", deviceDocs },
            { "UpdatedAt", now },
        };

        await Settings.ReplaceOneAsync(
            Builders<BsonDocument>.Filter.Eq("_id", tenantId),
            doc,
            new ReplaceOptions { IsUpsert = true },
            ct);

        await Audits.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Actor", access.Username },
            { "Action", "bark_alerts.save" },
            { "TargetType", "llmgw_bark_settings" },
            { "TargetId", tenantId },
            { "TargetName", "Bark 手机告警中心" },
            { "Success", true },
            { "Changes", new BsonDocument
                {
                    { "enabled", body.Enabled },
                    { "serverUrl", serverUrl },
                    { "deviceCount", deviceDocs.Count },
                    { "cooldownMinutes", cooldown },
                }
            },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        return await LoadSettingsDtoForTenantAsync(tenantId, ct);
    }

    public async Task<TestBarkAlertResultDto> SendTestPushAsync(
        HttpContext http,
        TestBarkAlertRequestDto? body,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantId = access.TenantId;
        var doc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
        if (doc is null)
            throw new KeyLoopException("BARK_NOT_CONFIGURED", "请先添加至少一台 Bark 接收设备并保存设置，再发送测试推送。", 400);

        var serverUrl = doc.AsNullableString("ServerUrl") ?? DefaultServerUrl;
        await EnsureSafeBarkServerUrlAsync(serverUrl, ct);

        var devices = ReadDeviceDocs(doc);
        if (!string.IsNullOrWhiteSpace(body?.DeviceId))
            devices = devices.Where(d => d.Id == body.DeviceId.Trim()).ToList();
        else
            devices = devices.Where(d => d.Enabled).ToList();

        if (devices.Count == 0)
            throw new KeyLoopException("NO_ENABLED_BARK_DEVICE", "当前没有已启用的 Bark 设备可接收测试推送，请先添加或启用设备。", 400);

        var kind = (body?.Kind ?? "pocket_switch").Trim().ToLowerInvariant();
        var (triggerKind, title, pushBody, level, continuousCall, deepLink) = kind switch
        {
            "all_unavailable" => (
                "test_all_unavailable",
                "[测试强响铃] 模型池全部不可用告警演练",
                "这是来自 LLM Gateway 控制台的强响铃演练：当某模型池内所有上游全部失败时会触发此级别（忽略静音持续响铃）。",
                "critical",
                true,
                "/logical-models"),
            "refill_recovered" => (
                "test_refill_recovered",
                "[测试恢复通知] 1 号主力口袋财务充值已归位",
                "这是来自 LLM Gateway 控制台的恢复通知演练：到达财务充值刷新时刻探测成功后，流量已自动切回 1 号主力口袋。",
                "active",
                false,
                "/platforms"),
            "caller_anomaly" => (
                "test_caller_anomaly",
                "[测试业务报错提醒] 某常用业务近 10 分钟连续失败 12 次",
                "这是来自 LLM Gateway 的业务连续报错聚合演练：同类异常每 30 分钟最多发 1 条，点击可直接查看失败原因。",
                "timeSensitive",
                false,
                "/logs?status=failed"),
            _ => (
                "test_pocket_switch",
                "[测试口袋切换] 1 号主力口袋耗尽 -> 已切 2 号超限口袋",
                "这是来自 LLM Gateway 控制台的时效通知演练：当次请求已在首字节前无感改走 2 号超限口袋（调用方 0 报错）。",
                "timeSensitive",
                false,
                "/platforms"),
        };

        var group = doc.AsNullableString("Group") ?? DefaultGroup;
        var consoleBase = doc.AsNullableString("ConsoleBaseUrl");
        var actionUrl = !string.IsNullOrWhiteSpace(consoleBase)
            ? consoleBase.Trim().TrimEnd('/') + deepLink
            : null;
        var pushEndpoint = $"{serverUrl.Trim().TrimEnd('/')}/push";
        var correlationId = "bark-test-" + Guid.NewGuid().ToString("N")[..16];

        var audits = new List<BarkDeliveryAuditDto>(devices.Count);
        var succeeded = 0;
        foreach (var dev in devices)
        {
            var decResult = GwApiKeyCrypto.Decrypt(dev.BarkKeyEncrypted, _config);
            if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText))
                throw new KeyLoopException("BARK_KEY_UNREADABLE", $"设备「{dev.Name}」的 Bark Key 密文无法解开，请重新粘贴保存。", 409);

            var delivery = await SendSingleAndPersistAuditAsync(
                tenantId,
                correlationId,
                triggerKind,
                pushEndpoint,
                group,
                dev,
                decResult.PlainText,
                title,
                pushBody,
                level,
                continuousCall,
                actionUrl,
                ct);
            audits.Add(delivery);
            if (delivery.LocalConclusion == "delivered")
                succeeded++;
        }

        return new TestBarkAlertResultDto
        {
            SentCount = audits.Count,
            SucceededCount = succeeded,
            Summary = succeeded == audits.Count
                ? $"已成功向 {succeeded} 台设备送达 Bark 推送，脱敏审计回执已落库。"
                : $"已发送 {audits.Count} 台设备，成功 {succeeded} 台、失败 {audits.Count - succeeded} 台，请查看下方脱敏响应诊断。",
            Deliveries = audits,
        };
    }

    public async Task TryNotifyRefillRecoveredAsync(
        string tenantId,
        string platformName,
        string pocketGroupName,
        int slot,
        bool manualTrigger,
        CancellationToken ct)
    {
        try
        {
            var doc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
            if (doc is null || doc.AsNullableBool("Enabled") != true || doc.AsNullableBool("NotifyOnRefillRecovered") == false)
                return;

            var serverUrl = doc.AsNullableString("ServerUrl") ?? DefaultServerUrl;
            if (!IsSafeBarkUrlFormat(serverUrl)) return;

            var devices = ReadDeviceDocs(doc).Where(d => d.Enabled).ToList();
            if (devices.Count == 0) return;

            var group = doc.AsNullableString("Group") ?? DefaultGroup;
            var consoleBase = doc.AsNullableString("ConsoleBaseUrl");
            var actionUrl = !string.IsNullOrWhiteSpace(consoleBase)
                ? consoleBase.Trim().TrimEnd('/') + "/platforms"
                : null;
            var pushEndpoint = $"{serverUrl.Trim().TrimEnd('/')}/push";
            var correlationId = "bark-refill-" + Guid.NewGuid().ToString("N")[..16];
            var triggerText = manualTrigger ? "手工确认充值探测通过" : "财务充值时间到点自动探测通过";
            var title = $"[额度已恢复] {platformName} · {slot} 号口袋已归位";
            var body = $"{pocketGroupName} 的 {slot} 号口袋（{triggerText}），后续请求已自动恢复优先走主力口袋。";

            foreach (var dev in devices)
            {
                var decResult = GwApiKeyCrypto.Decrypt(dev.BarkKeyEncrypted, _config);
                if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText)) continue;
                await SendSingleAndPersistAuditAsync(
                    tenantId, correlationId, "refill_recovered", pushEndpoint, group,
                    dev, decResult.PlainText, title, body, "active", false, actionUrl, ct);
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[BarkAlertConsoleService] 发送充值恢复 Bark 通知异常（已忽略）");
        }
    }

    public async Task TrySendCallerAnomalyAlertAsync(
        string tenantId,
        PrdAgent.LlmGw.ProactiveGovernance.AnomalyCluster cluster,
        int cooldownMinutes,
        CancellationToken ct)
    {
        try
        {
            var doc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
            if (doc is null || doc.AsNullableBool("Enabled") != true || doc.AsNullableBool("NotifyOnCallerAnomaly") == false)
                return;

            var serverUrl = doc.AsNullableString("ServerUrl") ?? DefaultServerUrl;
            if (!IsSafeBarkUrlFormat(serverUrl)) return;

            var devices = ReadDeviceDocs(doc).Where(d => d.Enabled).ToList();
            if (devices.Count == 0) return;

            // 30 分钟冷却去重：先检查冷却，仅在至少有一台设备真实送达后才写入冷却，避免解密/网络失败导致静默漏报
            var cooldowns = _gatewayDb.GetCollection<BsonDocument>("llmgw_bark_cooldowns");
            var dedupKey = $"caller-anomaly:{tenantId}:{cluster.ClusterKey}";
            var now = DateTime.UtcNow;
            var existingCooldown = await cooldowns.Find(Builders<BsonDocument>.Filter.Eq("_id", dedupKey)).FirstOrDefaultAsync(ct);
            var lastSentAt = existingCooldown?.AsNullableUtcDateTime("LastSentAt");
            if (lastSentAt is not null && (now - lastSentAt.Value).TotalMinutes < Math.Max(1, cooldownMinutes))
                return;

            var group = doc.AsNullableString("Group") ?? DefaultGroup;
            var consoleBase = doc.AsNullableString("ConsoleBaseUrl");
            var actionUrl = !string.IsNullOrWhiteSpace(consoleBase)
                ? consoleBase.Trim().TrimEnd('/') + cluster.LogsHref
                : null;
            var pushEndpoint = $"{serverUrl.Trim().TrimEnd('/')}/push";
            var correlationId = "bark-anom-" + Guid.NewGuid().ToString("N")[..16];
            var title = $"[{cluster.OwnerLabel}] {cluster.CallerDisplayName} 近 {cluster.WindowMinutes} 分钟连续失败 {cluster.FailureCount} 次";
            var body = $"{cluster.Detail} 点击直接打开对应失败记录查看原因。";

            var deliveredCount = 0;
            foreach (var dev in devices)
            {
                try
                {
                    var decResult = GwApiKeyCrypto.Decrypt(dev.BarkKeyEncrypted, _config);
                    if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText)) continue;
                    var delivery = await SendSingleAndPersistAuditAsync(
                        tenantId, correlationId, "caller_anomaly", pushEndpoint, group,
                        dev, decResult.PlainText, title, body, "timeSensitive", false, actionUrl, ct);
                    if (string.Equals(delivery.LocalConclusion, "delivered", StringComparison.OrdinalIgnoreCase))
                        deliveredCount++;
                }
                catch (Exception devEx)
                {
                    _logger.LogWarning(devEx, "[BarkAlertConsoleService] 向设备 {DeviceName} 发送调用方异常聚合通知失败", dev.Name);
                }
            }

            if (deliveredCount > 0)
            {
                await cooldowns.ReplaceOneAsync(
                    Builders<BsonDocument>.Filter.Eq("_id", dedupKey),
                    new BsonDocument
                    {
                        { "_id", dedupKey },
                        { "TenantId", tenantId },
                        { "TriggerKind", "caller_anomaly" },
                        { "LastSentAt", DateTime.UtcNow },
                    },
                    new ReplaceOptions { IsUpsert = true },
                    ct);
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[BarkAlertConsoleService] 发送调用方异常聚合 Bark 通知失败（已忽略）");
        }
    }

    public async Task<BarkDrillPushOutcome> SendDrillTestPushAsync(
        string tenantId,
        string callerDisplayName,
        CancellationToken ct)
    {
        try
        {
            var doc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
            if (doc is null || doc.AsNullableBool("Enabled") != true)
                return new BarkDrillPushOutcome(false, true, null, "尚未开启手机提醒（Bark），去「服务网关设置」打开并绑定手机即可接收异常提醒。");

            var devices = ReadDeviceDocs(doc).Where(d => d.Enabled).ToList();
            if (devices.Count == 0)
                return new BarkDrillPushOutcome(false, true, null, "已开启提醒但尚未添加启用的接收手机，请先绑定一台 Bark 设备。");

            var serverUrl = doc.AsNullableString("ServerUrl") ?? DefaultServerUrl;
            if (!IsSafeBarkUrlFormat(serverUrl))
                return new BarkDrillPushOutcome(false, false, null, "Bark 服务器地址不合法，请检查配置。");

            var group = doc.AsNullableString("Group") ?? DefaultGroup;
            var consoleBase = doc.AsNullableString("ConsoleBaseUrl");
            var actionUrl = !string.IsNullOrWhiteSpace(consoleBase)
                ? consoleBase.Trim().TrimEnd('/') + "/governance"
                : null;
            var pushEndpoint = $"{serverUrl.Trim().TrimEnd('/')}/push";
            var correlationId = "bark-drill-" + Guid.NewGuid().ToString("N")[..16];
            var title = $"[测试] 防中断检查通过 · {callerDisplayName}";
            var body = "这是一条来自 LLM Gateway 防中断检查的连通测试提醒（未改动任何线上配置）。";

            var sw = Stopwatch.StartNew();
            var delivered = 0;
            foreach (var dev in devices)
            {
                var decResult = GwApiKeyCrypto.Decrypt(dev.BarkKeyEncrypted, _config);
                if (!decResult.Success || string.IsNullOrWhiteSpace(decResult.PlainText)) continue;
                var audit = await SendSingleAndPersistAuditAsync(
                    tenantId, correlationId, "readiness_drill", pushEndpoint, group,
                    dev, decResult.PlainText, title, body, "active", false, actionUrl, ct);
                if (audit.LocalConclusion == "delivered") delivered++;
            }
            sw.Stop();

            return delivered > 0
                ? new BarkDrillPushOutcome(true, false, sw.ElapsedMilliseconds, $"已向 {delivered}/{devices.Count} 台值班手机发了一条「[测试] 防中断检查」提醒。")
                : new BarkDrillPushOutcome(false, false, sw.ElapsedMilliseconds, "测试提醒未能送达手机，请到手机提醒设置核对 Bark Key 或网络连通性。");
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[BarkAlertConsoleService] 演练测试推送异常");
            return new BarkDrillPushOutcome(false, false, null, "发送测试提醒时发生网络异常，请稍后重试。");
        }
    }

    private async Task<BarkAlertSettingsDto> LoadSettingsDtoForTenantAsync(string tenantId, CancellationToken ct)
    {
        var doc = await Settings.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
        var recentDocs = await Deliveries
            .Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
            .Limit(20)
            .ToListAsync(ct);

        var recent = recentDocs.Select(MapDeliveryAudit).ToList();
        if (doc is null)
        {
            return new BarkAlertSettingsDto
            {
                Enabled = false,
                ServerUrl = DefaultServerUrl,
                Group = DefaultGroup,
                NotifyOnPocketSwitch = true,
                NotifyOnUpstreamFailover = true,
                NotifyOnAllUnavailable = true,
                NotifyOnRefillRecovered = true,
                CooldownMinutes = 5,
                Devices = new(),
                RecentDeliveries = recent,
            };
        }

        var devices = ReadDeviceDocs(doc)
            .Select(d => new BarkDeviceItemDto
            {
                Id = d.Id,
                Name = d.Name,
                KeyFingerprint = d.KeyFingerprint,
                Enabled = d.Enabled,
                CreatedAt = d.CreatedAt.ToIso(),
            })
            .ToList();

        return new BarkAlertSettingsDto
        {
            Enabled = doc.AsNullableBool("Enabled") ?? false,
            ServerUrl = doc.AsNullableString("ServerUrl") ?? DefaultServerUrl,
            Group = doc.AsNullableString("Group") ?? DefaultGroup,
            ConsoleBaseUrl = doc.AsNullableString("ConsoleBaseUrl"),
            NotifyOnPocketSwitch = doc.AsNullableBool("NotifyOnPocketSwitch") ?? true,
            NotifyOnUpstreamFailover = doc.AsNullableBool("NotifyOnUpstreamFailover") ?? true,
            NotifyOnAllUnavailable = doc.AsNullableBool("NotifyOnAllUnavailable") ?? true,
            NotifyOnRefillRecovered = doc.AsNullableBool("NotifyOnRefillRecovered") ?? true,
            NotifyOnCallerAnomaly = doc.AsNullableBool("NotifyOnCallerAnomaly") ?? true,
            AnomalyWindowMinutes = doc.AsNullableInt("AnomalyWindowMinutes") ?? 10,
            AnomalyMinFailures = doc.AsNullableInt("AnomalyMinFailures") ?? 5,
            AnomalyMinFailureRatePercent = doc.AsNullableInt("AnomalyMinFailureRatePercent") ?? 15,
            AnomalyCooldownMinutes = doc.AsNullableInt("AnomalyCooldownMinutes") ?? 30,
            NotifyOnBusinessInputErrors = doc.AsNullableBool("NotifyOnBusinessInputErrors") ?? false,
            CooldownMinutes = doc.AsNullableInt("CooldownMinutes") ?? 5,
            Devices = devices,
            RecentDeliveries = recent,
            UpdatedAt = doc.AsNullableUtcDateTime("UpdatedAt").ToIso(),
        };
    }

    private sealed record StoredBarkDevice(
        string Id,
        string Name,
        string BarkKeyEncrypted,
        string KeyFingerprint,
        bool Enabled,
        DateTime? CreatedAt);

    private static List<StoredBarkDevice> ReadDeviceDocs(BsonDocument doc)
    {
        var list = new List<StoredBarkDevice>();
        if (!doc.TryGetValue("Devices", out var val) || !val.IsBsonArray) return list;
        foreach (var item in val.AsBsonArray.Where(x => x.IsBsonDocument).Select(x => x.AsBsonDocument))
        {
            var id = item.GetStringOrEmpty("_id");
            if (string.IsNullOrEmpty(id)) id = item.GetStringOrEmpty("Id");
            list.Add(new StoredBarkDevice(
                id,
                item.GetStringOrEmpty("Name"),
                item.GetStringOrEmpty("BarkKeyEncrypted"),
                item.GetStringOrEmpty("KeyFingerprint"),
                item.AsNullableBool("Enabled") ?? true,
                item.AsNullableUtcDateTime("CreatedAt")));
        }
        return list;
    }

    private async Task<BarkDeliveryAuditDto> SendSingleAndPersistAuditAsync(
        string tenantId,
        string correlationId,
        string triggerKind,
        string pushEndpoint,
        string group,
        StoredBarkDevice device,
        string plainBarkKey,
        string title,
        string body,
        string level,
        bool continuousCall,
        string? actionUrl,
        CancellationToken ct)
    {
        var auditId = Guid.NewGuid().ToString("N");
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
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(8));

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

            using var resp = await PinnedBarkHttpClient.SendAsync(req, timeoutCts.Token);
            receivedResponse = true;
            httpStatus = (int)resp.StatusCode;
            contentType = resp.Content.Headers.ContentType?.MediaType;
            var rawBytes = await resp.Content.ReadAsByteArrayAsync(timeoutCts.Token);
            originalBytes = rawBytes.Length;
            var rawText = Encoding.UTF8.GetString(rawBytes);
            bodySnapshot = RedactText(rawText.Replace(plainBarkKey, "[REDACTED_BARK_KEY]", StringComparison.Ordinal), 2048);
            truncated = rawText.Length > 2048;

            try
            {
                using var json = JsonDocument.Parse(rawText);
                parseSucceeded = true;
                if (json.RootElement.TryGetProperty("code", out var codeEl) && codeEl.TryGetInt32(out var c))
                    upstreamCode = c;
                if (json.RootElement.TryGetProperty("message", out var msgEl) && msgEl.ValueKind == JsonValueKind.String)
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
        }

        var endedAt = DateTime.UtcNow;
        var auditDoc = new BsonDocument
        {
            { "_id", auditId },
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

        await Deliveries.InsertOneAsync(auditDoc, cancellationToken: CancellationToken.None);
        return MapDeliveryAudit(auditDoc);
    }

    private static BarkDeliveryAuditDto MapDeliveryAudit(BsonDocument d) => new()
    {
        Id = d.GetStringOrEmpty("_id"),
        CorrelationId = d.GetStringOrEmpty("CorrelationId"),
        TriggerKind = d.GetStringOrEmpty("TriggerKind"),
        Level = d.GetStringOrEmpty("Level"),
        ContinuousCall = d.AsNullableBool("ContinuousCall") ?? false,
        Title = d.GetStringOrEmpty("Title"),
        DeviceId = d.GetStringOrEmpty("DeviceId"),
        DeviceName = d.GetStringOrEmpty("DeviceName"),
        DeviceKeyFingerprint = d.GetStringOrEmpty("DeviceKeyFingerprint"),
        RedactedUrl = d.GetStringOrEmpty("RedactedUrl"),
        HttpStatus = d.AsNullableInt("HttpStatus"),
        UpstreamCode = d.AsNullableInt("UpstreamCode"),
        RedactedUpstreamReason = d.AsNullableString("RedactedUpstreamReason"),
        BodySnapshot = d.AsNullableString("BodySnapshot"),
        ElapsedMs = d.AsNullableLong("ElapsedMs") ?? 0,
        LocalConclusion = d.GetStringOrEmpty("LocalConclusion"),
        StartedAt = d.AsNullableUtcDateTime("StartedAt").ToIso(),
    };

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
            if (addresses.Length == 0 || addresses.Any(IsPrivateOrReservedIp))
                throw new InvalidOperationException("Bark 出站连接被拒绝：目标域名解析到了内网或保留 IP。");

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

    /// <summary>用户如果把整串 https://api.day.app/AbCdEf12345/ 粘贴进来，自动提取中间的设备 Key。</summary>
    public static string ExtractCleanBarkDeviceKey(string? rawInput)
    {
        var trimmed = (rawInput ?? string.Empty).Trim();
        if (trimmed.Length == 0) return string.Empty;
        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri)
            && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp))
        {
            var firstSeg = uri.AbsolutePath.Trim('/').Split('/', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
            if (!string.IsNullOrWhiteSpace(firstSeg) && !string.Equals(firstSeg, "push", StringComparison.OrdinalIgnoreCase))
                return firstSeg.Trim();
        }
        return trimmed.Trim('/');
    }

    public static bool IsSafeBarkUrlFormat(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)) return false;
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
        if (uri.IsLoopback) return false;
        if (!string.IsNullOrEmpty(uri.UserInfo)) return false;
        if (IPAddress.TryParse(uri.Host, out var ip) && IsPrivateOrReservedIp(ip))
            return false;
        return true;
    }

    private static async Task EnsureSafeBarkServerUrlAsync(string serverUrl, CancellationToken ct)
    {
        if (!IsSafeBarkUrlFormat(serverUrl) || !Uri.TryCreate(serverUrl, UriKind.Absolute, out var uri))
            throw new KeyLoopException("UNSAFE_BARK_SERVER_URL", "Bark 服务器地址必须使用 https:// 公网域名，拒绝内网或本地回环地址。", 400);

        if (!IPAddress.TryParse(uri.Host, out _))
        {
            try
            {
                var addrs = await Dns.GetHostAddressesAsync(uri.Host, ct);
                if (addrs.Length == 0 || addrs.Any(IsPrivateOrReservedIp))
                    throw new KeyLoopException("UNSAFE_BARK_SERVER_URL", "Bark 服务器域名解析到了内网或保留 IP，已被出站安全策略拦截。", 400);
            }
            catch (SocketException)
            {
                throw new KeyLoopException("UNRESOLVABLE_BARK_SERVER_URL", $"无法解析 Bark 服务器域名 {uri.Host}，请检查拼写。", 400);
            }
        }
    }

    private static bool IsPrivateOrReservedIp(IPAddress ip)
        => !PrdAgent.GatewayTransport.SafeOutboundAddressPolicy.IsPublicAddress(ip);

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
