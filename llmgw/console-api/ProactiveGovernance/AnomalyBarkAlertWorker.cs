using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Alerts;
using PrdAgent.LlmGw.Logs;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Overview;

namespace PrdAgent.LlmGw.ProactiveGovernance;

/// <summary>
/// 后台巡检任务：每分钟扫描已启用「业务连续报错提醒」的租户，
/// 按（调用方 + 根因类别）聚合短窗口高频失败，命中门槛且不在 30 分钟冷却期内时通过 Bark 手机推送，
/// 并将第三方响应脱敏回执写入 llmgw_bark_deliveries。
/// </summary>
public sealed class AnomalyBarkAlertWorker : BackgroundService
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(60);

    private readonly IMongoDatabase _gatewayDb;
    private readonly BarkAlertConsoleService _barkService;
    private readonly ILogger<AnomalyBarkAlertWorker> _logger;

    public AnomalyBarkAlertWorker(
        IMongoDatabase gatewayDb,
        BarkAlertConsoleService barkService,
        ILogger<AnomalyBarkAlertWorker> logger)
    {
        _gatewayDb = gatewayDb;
        _barkService = barkService;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(25), stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await RunOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[AnomalyBarkAlertWorker] 本轮异常聚合巡检失败，下个周期重试");
            }

            try
            {
                await Task.Delay(PollInterval, stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    public async Task RunOnceAsync(CancellationToken ct)
    {
        var settingsCol = _gatewayDb.GetCollection<BsonDocument>(BarkAlertConsoleService.SettingsCollectionName);
        var logsCol = _gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");

        var enabledTenants = await settingsCol
            .Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("Enabled", true),
                Builders<BsonDocument>.Filter.Ne("NotifyOnCallerAnomaly", false)))
            .ToListAsync(ct);

        if (enabledTenants.Count == 0) return;

        var nowUtc = DateTime.UtcNow;
        var projection = Builders<BsonDocument>.Projection
            .Include("StartedAt")
            .Include("Status")
            .Include("StatusCode")
            .Include("Error")
            .Include("Provider")
            .Include("AppCallerCode")
            .Include("AppCallerCodeDisplayName")
            .Include("IsFallback")
            .Include("IsHealthProbe")
            .Include("RequestPurpose");

        foreach (var cfgDoc in enabledTenants)
        {
            var tenantId = cfgDoc.GetStringOrEmpty("_id");
            if (string.IsNullOrWhiteSpace(tenantId)) continue;

            var windowMinutes = Math.Clamp(cfgDoc.AsNullableInt("AnomalyWindowMinutes") ?? 10, 5, 60);
            var minFailures = Math.Clamp(cfgDoc.AsNullableInt("AnomalyMinFailures") ?? 5, 3, 100);
            var minFailureRate = Math.Clamp(cfgDoc.AsNullableInt("AnomalyMinFailureRatePercent") ?? 15, 5, 100);
            var cooldownMinutes = Math.Clamp(cfgDoc.AsNullableInt("AnomalyCooldownMinutes") ?? 30, 5, 240);
            var includeBusinessInput = cfgDoc.AsNullableBool("NotifyOnBusinessInputErrors") == true;

            var fromUtc = nowUtc.AddMinutes(-windowMinutes);
            var fb = Builders<BsonDocument>.Filter;
            var legacyOp = fb.Or(
                fb.Exists("Operation", false),
                fb.Eq("Operation", BsonNull.Value));
            var legacyBusiness = fb.And(
                legacyOp,
                fb.Ne("IsHealthProbe", true),
                fb.Or(
                    fb.Ne("RequestType", "video-gen"),
                    fb.Nin("HttpMethod", new[] { "GET", "DELETE" })));
            var businessOp = fb.Or(
                fb.In("Operation", new[] { "invoke", "submit" }),
                legacyBusiness);
            var filter = fb.And(
                fb.Eq("TenantId", tenantId),
                fb.Gte("StartedAt", fromUtc),
                fb.Lt("StartedAt", nowUtc.AddSeconds(5)),
                fb.Not(LogTraceQuery.LegacySummary),
                fb.Ne("IsHealthProbe", true),
                fb.Nin("RequestPurpose", OverviewConsolePolicy.ExcludedRequestPurposes),
                businessOp);

            // 流式游标累计完整配置窗口，不按固定条数截断，避免高吞吐租户下正常业务把低频持续失败业务挤出样本
            var window = new FailureDiagnosisPolicy.StreamingAnomalyWindow(
                nowUtc,
                windowMinutes: windowMinutes,
                minFailures: minFailures,
                minFailureRatePercent: minFailureRate,
                includeBusinessInput: includeBusinessInput);

            var anySample = false;
            using (var cursor = await logsCol.Find(filter)
                .Project(projection)
                .ToCursorAsync(ct))
            {
                while (await cursor.MoveNextAsync(ct))
                {
                    foreach (var d in cursor.Current)
                    {
                        if (OverviewConsolePolicy.IsExcludedTestOrProbeTraffic(
                                d.AsNullableBool("IsHealthProbe"),
                                d.AsNullableString("RequestPurpose")))
                        {
                            continue;
                        }

                        var startedAt = d.AsNullableUtcDateTime("StartedAt");
                        if (startedAt is null) continue;
                        anySample = true;
                        var callerCode = d.AsNullableString("AppCallerCode")?.Trim() ?? string.Empty;
                        var callerName = d.AsNullableString("AppCallerCodeDisplayName")?.Trim() ?? callerCode;
                        var status = d.GetStringOrEmpty("Status").Trim().ToLowerInvariant();

                        window.Add(new AnomalySample(
                            StartedAtUtc: startedAt.Value,
                            CallerCode: callerCode,
                            CallerDisplayName: callerName,
                            IsFailed: status == "failed",
                            Provider: d.AsNullableString("Provider"),
                            StatusCode: d.AsNullableInt("StatusCode"),
                            Error: d.AsNullableString("Error"),
                            IsFallback: d.AsNullableBool("IsFallback") == true));
                    }
                }
            }

            if (!anySample) continue;

            var clusters = window.Build();

            foreach (var cluster in clusters.Take(3))
            {
                await _barkService.TrySendCallerAnomalyAlertAsync(
                    tenantId,
                    cluster,
                    cooldownMinutes,
                    ct);
            }
        }
    }
}
