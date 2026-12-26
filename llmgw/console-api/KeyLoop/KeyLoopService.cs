using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Threading.Channels;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.LogicalModels;
using PrdAgent.LlmGw.Logs;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.KeyLoop;

/// <summary>
/// 上游密钥闭环核心服务（B1–B7、B9）。
/// </summary>
public sealed class KeyLoopService
{
    private static readonly TimeSpan ChinaOffset = TimeSpan.FromHours(8);

    private readonly IMongoDatabase _gatewayDb;
    private readonly IMongoDatabase _mapDb;
    private readonly IConfiguration _config;
    private readonly string _internalTenantId;
    private readonly UpstreamTestInvoker _invoker;
    private readonly ILogger<KeyLoopService> _logger;
    private static readonly SemaphoreSlim RotationEnqueueGate = new(1, 1);
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> TenantProviderVerifyGates = new(StringComparer.Ordinal);
    private const int MaxManualVerifyTargets = 50;
    private string? _lastClaimedRotationTenantId;
    private readonly Channel<string> _wakeupChannel = Channel.CreateUnbounded<string>(new UnboundedChannelOptions
    {
        SingleReader = true,
        SingleWriter = false,
    });

    public KeyLoopService(
        IMongoDatabase gatewayDb,
        IMongoDatabase mapDb,
        IConfiguration config,
        string internalTenantId,
        UpstreamTestInvoker invoker,
        ILogger<KeyLoopService> logger)
    {
        _gatewayDb = gatewayDb;
        _mapDb = mapDb;
        _config = config;
        _internalTenantId = internalTenantId;
        _invoker = invoker;
        _logger = logger;
    }

    public ChannelReader<string> WakeupReader => _wakeupChannel.Reader;

    private IMongoCollection<BsonDocument> GwPlatforms => _gatewayDb.GetCollection<BsonDocument>("llmgw_platforms");
    private IMongoCollection<BsonDocument> GwModels => _gatewayDb.GetCollection<BsonDocument>("llmgw_models");
    private IMongoCollection<BsonDocument> GwPocketGroups => _gatewayDb.GetCollection<BsonDocument>(PrdAgent.LlmGw.KeyPockets.PocketSchedulePolicy.CollectionName);
    private IMongoCollection<BsonDocument> GwExchanges => _gatewayDb.GetCollection<BsonDocument>("llmgw_model_exchanges");
    private IMongoCollection<BsonDocument> GwLogicalModels => _gatewayDb.GetCollection<BsonDocument>("llmgw_logical_models");
    private IMongoCollection<BsonDocument> GwOfferings => _gatewayDb.GetCollection<BsonDocument>("llmgw_model_offerings");
    private IMongoCollection<BsonDocument> Logs => _gatewayDb.GetCollection<BsonDocument>("llmrequestlogs");
    private IMongoCollection<BsonDocument> Audits => _gatewayDb.GetCollection<BsonDocument>("llmgw_operation_audits");
    private IMongoCollection<BsonDocument> RotationTests => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.RotationTestsCollection);
    private IMongoCollection<BsonDocument> RotationSlots => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.RotationSlotsCollection);
    private IMongoCollection<BsonDocument> ModelTests => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.ModelTestsCollection);
    private IMongoCollection<BsonDocument> Evidence => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.UpstreamEvidenceCollection);
    private IMongoCollection<BsonDocument> Alerts => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.KeyAlertsCollection);
    private IMongoCollection<BsonDocument> FallbackVerifications => _gatewayDb.GetCollection<BsonDocument>(KeyLoopConstants.FallbackVerificationsCollection);

    private IMongoCollection<BsonDocument> MapPlatforms => _mapDb.GetCollection<BsonDocument>("llmplatforms");
    private IMongoCollection<BsonDocument> MapModels => _mapDb.GetCollection<BsonDocument>("llmmodels");
    private IMongoCollection<BsonDocument> MapExchanges => _mapDb.GetCollection<BsonDocument>("model_exchanges");

    public string? TryReadStoredFingerprint(BsonDocument? doc, string encryptedField = "ApiKeyEncrypted")
    {
        if (doc is null) return null;
        var encrypted = doc.AsNullableString(encryptedField);
        if (string.IsNullOrWhiteSpace(encrypted)) return null;
        var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
        return dec.Success ? KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText) : null;
    }

    // ────────────────────────── B1 + B6 + B7 + B9 只读概览 ──────────────────────────

    public async Task<ProviderKeyOverviewDataDto> GetProviderKeyOverviewAsync(HttpContext http, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var nowUtc = DateTime.UtcNow;

        var platforms = await LoadVisiblePlatformsAsync(access.TenantId, ct);
        var models = await LoadVisibleModelsAsync(access.TenantId, ct);
        var platformIds = platforms.Select(p => p.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();

        // 批量加载兜底验证记录（用于尚未导入到 GW 的内部租户 MAP 来源平台）
        var fallbackVerifyMap = platformIds.Count == 0
            ? new Dictionary<string, BsonDocument>(StringComparer.Ordinal)
            : (await FallbackVerifications.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                    Builders<BsonDocument>.Filter.Eq("TargetType", "platform"),
                    Builders<BsonDocument>.Filter.In("TargetId", platformIds)))
                .ToListAsync(ct))
                .ToDictionary(d => d.GetStringOrEmpty("TargetId"), d => d, StringComparer.Ordinal);

        // 批量加载操作审计中的平台密钥记录
        var keyAudits = platformIds.Count == 0
            ? new List<BsonDocument>()
            : await Audits.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                    Builders<BsonDocument>.Filter.In("TargetType", new[] { "llmgw_platform", "platform" }),
                    Builders<BsonDocument>.Filter.In("TargetId", platformIds),
                    Builders<BsonDocument>.Filter.In("Action", new[]
                    {
                        "platform.create",
                        "platform.rotate_api_key",
                        "platform.delete_api_key",
                    }),
                    Builders<BsonDocument>.Filter.Eq("Success", true)))
                .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
                .Limit(500)
                .ToListAsync(ct);

        var testSummaries = await LoadRotationTestSummariesAsync(access.TenantId, keyAudits, ct);

        // 一次聚合查询 24h 调用与失败统计 + 近 24h 最近一次调用状态/状态码 + 近 30 天最近调用时间（排除健康探测与测试流量）
        var stats24hByPlatform = new Dictionary<string, (long Calls, long Succeeded, long Failed, DateTime? LastAt, string? LastStatus, int? LastHttpStatus)>(StringComparer.Ordinal);
        var lastCall30dByPlatform = new Dictionary<string, DateTime>(StringComparer.Ordinal);

        if (platformIds.Count > 0)
        {
            var from24h = nowUtc.AddHours(-24);
            var filter24h = TenantAccess.FilterTeamScope(http, Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Gte("StartedAt", from24h),
                Builders<BsonDocument>.Filter.In("PlatformId", platformIds),
                BuildCleanBusinessLogFilter()));

            var agg24h = await Logs.Aggregate()
                .Match(filter24h)
                .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
                .Group(new BsonDocument
                {
                    { "_id", "$PlatformId" },
                    { "calls", new BsonDocument("$sum", 1) },
                    { "succeeded", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                        { new BsonDocument("$eq", new BsonArray { "$Status", "succeeded" }), 1, 0 })) },
                    { "failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                        { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                    { "lastAt", new BsonDocument("$first", "$StartedAt") },
                    { "lastStatus", new BsonDocument("$first", "$Status") },
                    { "lastHttpStatus", new BsonDocument("$first", "$StatusCode") },
                })
                .ToListAsync(ct);

            foreach (var row in agg24h)
            {
                var pid = row.GetStringOrEmpty("_id");
                if (pid.Length == 0) continue;
                stats24hByPlatform[pid] = (
                    row.AsNullableLong("calls") ?? 0,
                    row.AsNullableLong("succeeded") ?? 0,
                    row.AsNullableLong("failed") ?? 0,
                    row.AsNullableUtcDateTime("lastAt"),
                    row.AsNullableString("lastStatus"),
                    row.AsNullableInt("lastHttpStatus"));
            }

            var missingLastIds = platformIds.Where(id => !stats24hByPlatform.ContainsKey(id)).ToList();
            if (missingLastIds.Count > 0)
            {
                var filter30d = TenantAccess.FilterTeamScope(http, Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Gte("StartedAt", nowUtc.AddDays(-30)),
                    Builders<BsonDocument>.Filter.In("PlatformId", missingLastIds),
                    BuildCleanBusinessLogFilter()));

                var aggLast = await Logs.Aggregate()
                    .Match(filter30d)
                    .Group(new BsonDocument
                    {
                        { "_id", "$PlatformId" },
                        { "lastAt", new BsonDocument("$max", "$StartedAt") },
                    })
                    .ToListAsync(ct);

                foreach (var row in aggLast)
                {
                    var pid = row.GetStringOrEmpty("_id");
                    if (pid.Length > 0 && row.AsNullableUtcDateTime("lastAt") is DateTime dt)
                        lastCall30dByPlatform[pid] = dt;
                }
            }
        }

        var modelsByPlatform = models
            .Where(m => !string.IsNullOrWhiteSpace(m.AsNullableString("PlatformId")))
            .GroupBy(m => m.GetStringOrEmpty("PlatformId"), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var auditsByPlatform = keyAudits
            .GroupBy(a => a.GetStringOrEmpty("TargetId"), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var items = new List<ProviderKeyOverviewDto>(platforms.Count);
        foreach (var pDoc in platforms)
        {
            var pid = pDoc.GetStringOrEmpty("_id");
            var (keyStatus, keyFp) = KeyLoopPolicy.InspectEncryptedKey(pDoc.AsNullableString("ApiKeyEncrypted"), _config, revealFp);
            var pAudits = auditsByPlatform.GetValueOrDefault(pid) ?? [];
            var history = BuildKeyHistory(pAudits, "platform", revealFp, testSummaries);

            string? recordedAt = null;
            string? recordedBy = null;
            if (keyStatus != "missing")
            {
                var latestSet = pAudits.FirstOrDefault(a => a.GetStringOrEmpty("Action") is "platform.rotate_api_key" or "platform.create");
                if (latestSet is not null)
                {
                    recordedAt = latestSet.AsNullableUtcDateTime("CreatedAt").ToIso();
                    recordedBy = latestSet.AsNullableString("ActorUsername");
                }
                else
                {
                    recordedAt = (pDoc.AsNullableUtcDateTime("UpdatedAt") ?? pDoc.AsNullableUtcDateTime("CreatedAt")).ToIso();
                    recordedBy = null;
                }
            }

            var pModels = modelsByPlatform.GetValueOrDefault(pid) ?? [];
            var modelCount = pModels.Count;
            var enabledCount = pModels.Count(m => m.AsNullableBool("Enabled") ?? true);
            var ownCount = pModels.Count(m => !string.IsNullOrWhiteSpace(m.AsNullableString("ApiKeyEncrypted")));
            var inheritCount = Math.Max(0, modelCount - ownCount);

            long calls24 = 0;
            long failed24 = 0;
            double? succRate24 = null;
            DateTime? lastCallAt = null;
            string? lastCallStatus24 = null;
            int? lastCallHttp24 = null;
            if (stats24hByPlatform.TryGetValue(pid, out var st))
            {
                calls24 = st.Calls;
                failed24 = st.Failed;
                succRate24 = st.Calls > 0 ? Math.Round(st.Succeeded * 100.0 / st.Calls, 1, MidpointRounding.AwayFromZero) : null;
                lastCallAt = st.LastAt;
                lastCallStatus24 = st.LastStatus;
                lastCallHttp24 = st.LastHttpStatus;
            }
            else if (lastCall30dByPlatform.TryGetValue(pid, out var dt30))
            {
                lastCallAt = dt30;
            }

            var verifySub = ReadVerificationSubDoc(pDoc)
                ?? (fallbackVerifyMap.TryGetValue(pid, out var fbDoc) ? ReadVerificationSubDoc(fbDoc) : null);
            var verification = MapKeyVerification(keyStatus, verifySub);

            items.Add(new ProviderKeyOverviewDto
            {
                PlatformId = pid,
                KeyStatus = keyStatus,
                KeyFingerprint = keyFp,
                KeyRecordedAt = recordedAt,
                KeyRecordedBy = recordedBy,
                Verification = verification,
                ModelCount = modelCount,
                EnabledModelCount = enabledCount,
                InheritModelCount = inheritCount,
                OwnKeyModelCount = ownCount,
                Calls24h = calls24,
                Failed24h = failed24,
                SuccessRate24h = succRate24,
                LastCallAt = lastCallAt.ToIso(),
                LastCallStatus24h = lastCallStatus24,
                LastCallHttpStatus24h = lastCallHttp24,
                KeyHistory = history,
                VerificationSchedule = new VerificationScheduleDto(),
            });
        }

        return new ProviderKeyOverviewDataDto
        {
            Items = items,
            RevealFingerprint = revealFp,
            GeneratedAt = ((DateTime?)nowUtc).ToIso()!,
        };
    }

    public async Task<ExchangeKeyOverviewDataDto> GetExchangeKeyOverviewAsync(HttpContext http, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var nowUtc = DateTime.UtcNow;

        var exchanges = await LoadVisibleExchangesAsync(access.TenantId, ct);
        var exchangeIds = exchanges.Select(d => d.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToList();

        var fallbackVerifyMap = exchangeIds.Count == 0
            ? new Dictionary<string, BsonDocument>(StringComparer.Ordinal)
            : (await FallbackVerifications.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                    Builders<BsonDocument>.Filter.Eq("TargetType", "exchange"),
                    Builders<BsonDocument>.Filter.In("TargetId", exchangeIds)))
                .ToListAsync(ct))
                .ToDictionary(d => d.GetStringOrEmpty("TargetId"), d => d, StringComparer.Ordinal);

        var keyAudits = exchangeIds.Count == 0
            ? new List<BsonDocument>()
            : await Audits.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                    Builders<BsonDocument>.Filter.In("TargetType", new[] { "llmgw_model_exchange", "exchange" }),
                    Builders<BsonDocument>.Filter.In("TargetId", exchangeIds),
                    Builders<BsonDocument>.Filter.In("Action", new[]
                    {
                        "exchange.create",
                        "exchange.rotate_api_key",
                        "exchange.delete_api_key",
                    }),
                    Builders<BsonDocument>.Filter.Eq("Success", true)))
                .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
                .Limit(500)
                .ToListAsync(ct);

        var testSummaries = await LoadRotationTestSummariesAsync(access.TenantId, keyAudits, ct);
        var auditsByExchange = keyAudits
            .GroupBy(a => a.GetStringOrEmpty("TargetId"), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var items = new List<ExchangeKeyOverviewDto>(exchanges.Count);
        foreach (var exDoc in exchanges)
        {
            var exId = exDoc.GetStringOrEmpty("_id");
            var (keyStatus, keyFp) = KeyLoopPolicy.InspectEncryptedKey(exDoc.AsNullableString("TargetApiKeyEncrypted"), _config, revealFp);
            var exAudits = auditsByExchange.GetValueOrDefault(exId) ?? [];
            var history = BuildKeyHistory(exAudits, "exchange", revealFp, testSummaries);

            string? recordedAt = null;
            string? recordedBy = null;
            if (keyStatus != "missing")
            {
                var latestSet = exAudits.FirstOrDefault(a => a.GetStringOrEmpty("Action") is "exchange.rotate_api_key" or "exchange.create");
                if (latestSet is not null)
                {
                    recordedAt = latestSet.AsNullableUtcDateTime("CreatedAt").ToIso();
                    recordedBy = latestSet.AsNullableString("ActorUsername");
                }
                else
                {
                    recordedAt = (exDoc.AsNullableUtcDateTime("UpdatedAt") ?? exDoc.AsNullableUtcDateTime("CreatedAt")).ToIso();
                }
            }

            var verifySub = ReadVerificationSubDoc(exDoc)
                ?? (fallbackVerifyMap.TryGetValue(exId, out var fbDoc) ? ReadVerificationSubDoc(fbDoc) : null);
            var verification = MapKeyVerification(keyStatus, verifySub);

            items.Add(new ExchangeKeyOverviewDto
            {
                ExchangeId = exId,
                KeyStatus = keyStatus,
                KeyFingerprint = keyFp,
                KeyRecordedAt = recordedAt,
                KeyRecordedBy = recordedBy,
                Verification = verification,
                KeyHistory = history,
            });
        }

        return new ExchangeKeyOverviewDataDto
        {
            Items = items,
            RevealFingerprint = revealFp,
            GeneratedAt = ((DateTime?)nowUtc).ToIso()!,
        };
    }

    public async Task<ModelKeyUsageDataDto> GetModelKeyUsageAsync(HttpContext http, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var nowUtc = DateTime.UtcNow;

        var platforms = await LoadVisiblePlatformsAsync(access.TenantId, ct);
        var models = await LoadVisibleModelsAsync(access.TenantId, ct);

        var platformKeyMap = new Dictionary<string, (string Status, string? Fingerprint)>(StringComparer.Ordinal);
        foreach (var p in platforms)
        {
            var pid = p.GetStringOrEmpty("_id");
            if (pid.Length == 0) continue;
            platformKeyMap[pid] = KeyLoopPolicy.InspectEncryptedKey(p.AsNullableString("ApiKeyEncrypted"), _config, revealFp);
        }

        // 建立 (PlatformId, ModelNameLower) -> ModelId 映射表；以及同名唯一回退表
        var exactLookup = new Dictionary<(string PlatformId, string ModelLower), string>();
        var nameOnlyLookup = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in models)
        {
            var mid = m.GetStringOrEmpty("_id");
            var pid = m.GetStringOrEmpty("PlatformId");
            var mName = m.GetStringOrEmpty("ModelName").Trim();
            if (mid.Length == 0 || mName.Length == 0) continue;

            if (pid.Length > 0)
            {
                exactLookup.TryAdd((pid, mName.ToLowerInvariant()), mid);
            }
            if (!nameOnlyLookup.TryGetValue(mName, out var list))
            {
                list = new List<string>();
                nameOnlyLookup[mName] = list;
            }
            list.Add(mid);
        }

        string? MatchLogToModelId(string? platformId, string? modelName)
        {
            if (string.IsNullOrWhiteSpace(modelName)) return null;
            var cleanModel = modelName.Trim();
            if (!string.IsNullOrWhiteSpace(platformId)
                && exactLookup.TryGetValue((platformId.Trim(), cleanModel.ToLowerInvariant()), out var exactId))
            {
                return exactId;
            }
            if (nameOnlyLookup.TryGetValue(cleanModel, out var candidates) && candidates.Count == 1)
            {
                return candidates[0];
            }
            return null;
        }

        // 计算 UTC+8 的近 14 天日界（最后一项为今天 UTC+8）
        var todayCst = (nowUtc + ChinaOffset).Date;
        var start14dCst = todayCst.AddDays(-13);
        var from14dUtc = DateTime.SpecifyKind(start14dCst - ChinaOffset, DateTimeKind.Utc);
        var from7dUtc = nowUtc.AddDays(-7);
        var from1hUtc = nowUtc.AddHours(-1);

        var dayKeys = Enumerable.Range(0, 14)
            .Select(i => start14dCst.AddDays(i).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture))
            .ToArray();
        var daySlotIndex = dayKeys
            .Select((d, idx) => (d, idx))
            .ToDictionary(x => x.d, x => x.idx, StringComparer.Ordinal);

        // 单次 $facet 聚合计算 14 天日分布、7 天统计、7 天 Top 调用方、1 小时失败告警
        var baseLogFilter = TenantAccess.FilterTeamScope(http, Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Gte("StartedAt", from14dUtc),
            BuildCleanBusinessLogFilter()));

        var facetStage = new BsonDocument("$facet", new BsonDocument
        {
            {
                "daily14d", new BsonArray
                {
                    new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", new BsonDocument
                            {
                                { "p", "$PlatformId" },
                                { "m", "$Model" },
                                { "d", new BsonDocument("$dateToString", new BsonDocument
                                    {
                                        { "format", "%Y-%m-%d" },
                                        { "date", "$StartedAt" },
                                        { "timezone", "+08:00" },
                                    }) },
                            }
                        },
                        { "calls", new BsonDocument("$sum", 1) },
                        { "failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                            { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                        { "lastAt", new BsonDocument("$max", "$StartedAt") },
                    }),
                }
            },
            {
                "summary7d", new BsonArray
                {
                    new BsonDocument("$match", new BsonDocument("StartedAt", new BsonDocument("$gte", from7dUtc))),
                    new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", new BsonDocument { { "p", "$PlatformId" }, { "m", "$Model" } } },
                        { "calls", new BsonDocument("$sum", 1) },
                        { "succeeded", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                            { new BsonDocument("$eq", new BsonArray { "$Status", "succeeded" }), 1, 0 })) },
                        { "failed", new BsonDocument("$sum", new BsonDocument("$cond", new BsonArray
                            { new BsonDocument("$eq", new BsonArray { "$Status", "failed" }), 1, 0 })) },
                    }),
                }
            },
            {
                "callers7d", new BsonArray
                {
                    new BsonDocument("$match", new BsonDocument("StartedAt", new BsonDocument("$gte", from7dUtc))),
                    new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", new BsonDocument
                            {
                                { "p", "$PlatformId" },
                                { "m", "$Model" },
                                { "c", new BsonDocument("$ifNull", new BsonArray { "$AppCallerCode", "$ClientCode" }) },
                            }
                        },
                        { "calls", new BsonDocument("$sum", 1) },
                    }),
                }
            },
            {
                "durations7d", new BsonArray
                {
                    new BsonDocument("$match", new BsonDocument
                    {
                        { "StartedAt", new BsonDocument("$gte", from7dUtc) },
                        { "DurationMs", new BsonDocument("$gt", 0) },
                    }),
                    new BsonDocument("$sort", new BsonDocument("StartedAt", -1)),
                    new BsonDocument("$limit", 25000),
                    new BsonDocument("$project", new BsonDocument
                    {
                        { "_id", 0 },
                        { "p", "$PlatformId" },
                        { "m", "$Model" },
                        { "ms", "$DurationMs" },
                    }),
                }
            },
            {
                "failed1h", new BsonArray
                {
                    new BsonDocument("$match", new BsonDocument
                    {
                        { "StartedAt", new BsonDocument("$gte", from1hUtc) },
                        { "Status", "failed" },
                    }),
                    new BsonDocument("$group", new BsonDocument
                    {
                        { "_id", new BsonDocument { { "p", "$PlatformId" }, { "m", "$Model" }, { "code", "$StatusCode" } } },
                        { "failed", new BsonDocument("$sum", 1) },
                    }),
                }
            },
        });

        var facetPipeline = new EmptyPipelineDefinition<BsonDocument>()
            .Match(baseLogFilter)
            .AppendStage<BsonDocument, BsonDocument, BsonDocument>(facetStage);

        var facetDoc = models.Count == 0
            ? null
            : await Logs.Aggregate(facetPipeline).FirstOrDefaultAsync(ct);

        var dailyCallsByModel = new Dictionary<string, (long[] Calls, long[] Failed, DateTime? LastAt)>(StringComparer.Ordinal);
        var summary7dByModel = new Dictionary<string, (long Calls, long Succeeded, long Failed)>(StringComparer.Ordinal);
        var callersByModel = new Dictionary<string, Dictionary<string, long>>(StringComparer.Ordinal);
        var durationsByModel = new Dictionary<string, List<long>>(StringComparer.Ordinal);
        var failed1hByModel = new Dictionary<string, List<(int? Code, long Count)>>(StringComparer.Ordinal);

        if (facetDoc is not null)
        {
            foreach (var item in ReadFacetArray(facetDoc, "daily14d"))
            {
                var idDoc = item["_id"].AsBsonDocument;
                var mid = MatchLogToModelId(idDoc.AsNullableString("p"), idDoc.AsNullableString("m"));
                if (mid is null) continue;
                if (!dailyCallsByModel.TryGetValue(mid, out var slot))
                {
                    slot = (new long[14], new long[14], null);
                }
                var dayStr = idDoc.GetStringOrEmpty("d");
                if (daySlotIndex.TryGetValue(dayStr, out var dIdx))
                {
                    slot.Calls[dIdx] += item.AsNullableLong("calls") ?? 0;
                    slot.Failed[dIdx] += item.AsNullableLong("failed") ?? 0;
                }
                var rowLast = item.AsNullableUtcDateTime("lastAt");
                if (rowLast.HasValue && (!slot.LastAt.HasValue || rowLast.Value > slot.LastAt.Value))
                    slot.LastAt = rowLast;
                dailyCallsByModel[mid] = slot;
            }

            foreach (var item in ReadFacetArray(facetDoc, "summary7d"))
            {
                var idDoc = item["_id"].AsBsonDocument;
                var mid = MatchLogToModelId(idDoc.AsNullableString("p"), idDoc.AsNullableString("m"));
                if (mid is null) continue;
                var cur = summary7dByModel.GetValueOrDefault(mid);
                summary7dByModel[mid] = (
                    cur.Calls + (item.AsNullableLong("calls") ?? 0),
                    cur.Succeeded + (item.AsNullableLong("succeeded") ?? 0),
                    cur.Failed + (item.AsNullableLong("failed") ?? 0));
            }

            foreach (var item in ReadFacetArray(facetDoc, "callers7d"))
            {
                var idDoc = item["_id"].AsBsonDocument;
                var mid = MatchLogToModelId(idDoc.AsNullableString("p"), idDoc.AsNullableString("m"));
                if (mid is null) continue;
                var callerName = idDoc.AsNullableString("c")?.Trim();
                if (string.IsNullOrWhiteSpace(callerName)) callerName = "未声明调用方";
                if (!callersByModel.TryGetValue(mid, out var cmap))
                {
                    cmap = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
                    callersByModel[mid] = cmap;
                }
                cmap[callerName] = cmap.GetValueOrDefault(callerName) + (item.AsNullableLong("calls") ?? 0);
            }

            foreach (var item in ReadFacetArray(facetDoc, "durations7d"))
            {
                var mid = MatchLogToModelId(item.AsNullableString("p"), item.AsNullableString("m"));
                var ms = item.AsNullableLong("ms");
                if (mid is null || ms is not > 0) continue;
                if (!durationsByModel.TryGetValue(mid, out var dlist))
                {
                    dlist = new List<long>();
                    durationsByModel[mid] = dlist;
                }
                dlist.Add(ms.Value);
            }

            foreach (var item in ReadFacetArray(facetDoc, "failed1h"))
            {
                var idDoc = item["_id"].AsBsonDocument;
                var mid = MatchLogToModelId(idDoc.AsNullableString("p"), idDoc.AsNullableString("m"));
                if (mid is null) continue;
                if (!failed1hByModel.TryGetValue(mid, out var flist))
                {
                    flist = new List<(int? Code, long Count)>();
                    failed1hByModel[mid] = flist;
                }
                flist.Add((idDoc.AsNullableInt("code"), item.AsNullableLong("failed") ?? 0));
            }
        }

        // 加载引用每个型号的公开模型（llmgw_logical_models + llmgw_model_offerings）
        var offerings = await GwOfferings.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                Builders<BsonDocument>.Filter.Eq("TargetKind", "model"),
                Builders<BsonDocument>.Filter.Not(Builders<BsonDocument>.Filter.Exists("SupersededByOfferingId"))))
            .Project(Builders<BsonDocument>.Projection.Include("TargetId").Include("LogicalModelId"))
            .ToListAsync(ct);

        var logicalDocs = offerings.Count == 0
            ? new List<BsonDocument>()
            : await GwLogicalModels.Find(Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId))
                .Project(Builders<BsonDocument>.Projection.Include("PublicId").Include("Enabled"))
                .ToListAsync(ct);

        var logicalById = logicalDocs
            .Where(l => l.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(l => l.GetStringOrEmpty("_id"), l => l, StringComparer.Ordinal);

        var publicModelsByTarget = new Dictionary<string, List<PublicModelRefDto>>(StringComparer.Ordinal);
        foreach (var off in offerings)
        {
            var tid = off.GetStringOrEmpty("TargetId");
            var lid = off.GetStringOrEmpty("LogicalModelId");
            if (tid.Length == 0 || !logicalById.TryGetValue(lid, out var lDoc)) continue;
            if (!publicModelsByTarget.TryGetValue(tid, out var refs))
            {
                refs = new List<PublicModelRefDto>();
                publicModelsByTarget[tid] = refs;
            }
            if (refs.All(r => r.Id != lid))
            {
                refs.Add(new PublicModelRefDto
                {
                    Id = lid,
                    PublicId = lDoc.GetStringOrEmpty("PublicId"),
                    Enabled = lDoc.AsNullableBool("Enabled") ?? true,
                });
            }
        }

        var resultItems = new List<ModelKeyUsageDto>(models.Count);
        foreach (var mDoc in models)
        {
            var mid = mDoc.GetStringOrEmpty("_id");
            var pid = mDoc.GetStringOrEmpty("PlatformId");
            var ownEnc = mDoc.AsNullableString("ApiKeyEncrypted");
            var hasOwn = !string.IsNullOrWhiteSpace(ownEnc);
            var keyMode = hasOwn ? "own" : "inherit";

            string keyStatus;
            string? keyFp;
            if (hasOwn)
            {
                (keyStatus, keyFp) = KeyLoopPolicy.InspectEncryptedKey(ownEnc, _config, revealFp);
            }
            else if (pid.Length > 0 && platformKeyMap.TryGetValue(pid, out var pKey))
            {
                (keyStatus, keyFp) = pKey;
            }
            else
            {
                (keyStatus, keyFp) = ("missing", null);
            }

            var sum7 = summary7dByModel.GetValueOrDefault(mid);
            double? succRate7 = sum7.Calls > 0
                ? Math.Round(sum7.Succeeded * 100.0 / sum7.Calls, 1, MidpointRounding.AwayFromZero)
                : null;

            long? p95 = null;
            if (durationsByModel.TryGetValue(mid, out var dList) && dList.Count > 0)
            {
                dList.Sort();
                var idx = Math.Clamp((int)Math.Ceiling(dList.Count * 0.95d) - 1, 0, dList.Count - 1);
                p95 = dList[idx];
            }

            var daily = new List<ModelDailyCallDto>(14);
            DateTime? lastAt = null;
            if (dailyCallsByModel.TryGetValue(mid, out var dSlot))
            {
                lastAt = dSlot.LastAt;
                for (var i = 0; i < 14; i++)
                {
                    daily.Add(new ModelDailyCallDto
                    {
                        Date = dayKeys[i],
                        Calls = dSlot.Calls[i],
                        Failed = dSlot.Failed[i],
                    });
                }
            }
            else
            {
                for (var i = 0; i < 14; i++)
                    daily.Add(new ModelDailyCallDto { Date = dayKeys[i], Calls = 0, Failed = 0 });
            }

            var topCallers = new List<ModelTopCallerDto>();
            if (callersByModel.TryGetValue(mid, out var cMap) && sum7.Calls > 0)
            {
                foreach (var kv in cMap.OrderByDescending(x => x.Value).ThenBy(x => x.Key, StringComparer.OrdinalIgnoreCase).Take(3))
                {
                    topCallers.Add(new ModelTopCallerDto
                    {
                        Name = kv.Key,
                        Calls = kv.Value,
                        Pct = Math.Round(kv.Value * 100.0 / sum7.Calls, 1, MidpointRounding.AwayFromZero),
                    });
                }
            }

            string? alert = null;
            if (failed1hByModel.TryGetValue(mid, out var f1h) && f1h.Count > 0)
            {
                var totalFail1h = f1h.Sum(x => x.Count);
                var topCode = f1h.Where(x => x.Code.HasValue).OrderByDescending(x => x.Count).Select(x => x.Code).FirstOrDefault();
                alert = KeyLoopPolicy.FormatRecentFailureAlert(totalFail1h, topCode);
            }

            var pubList = publicModelsByTarget.TryGetValue(mid, out var pRefs)
                ? pRefs.OrderBy(x => x.PublicId, StringComparer.OrdinalIgnoreCase).ToList()
                : new List<PublicModelRefDto>();

            resultItems.Add(new ModelKeyUsageDto
            {
                ModelId = mid,
                KeyMode = keyMode,
                KeyFingerprint = keyFp,
                KeyStatus = keyStatus,
                Calls7d = sum7.Calls,
                Failed7d = sum7.Failed,
                SuccessRate7d = succRate7,
                P95Ms7d = p95,
                Daily = daily,
                LastCallAt = lastAt.ToIso(),
                TopCallers = topCallers,
                PublicModels = pubList,
                Alert = alert,
                Probe = new ModelProbeBriefDto
                {
                    Enabled = mDoc.AsNullableBool("ProbeEnabled") == true,
                    IntervalMinutes = mDoc.AsNullableInt("ProbeIntervalMinutes") ?? KeyLoopConstants.DefaultVerifyIntervalMinutes,
                },
            });
        }

        return new ModelKeyUsageDataDto
        {
            Items = resultItems,
            RevealFingerprint = revealFp,
            GeneratedAt = ((DateTime?)nowUtc).ToIso()!,
        };
    }

    public async Task<ModelChangesDataDto> GetModelChangesAsync(HttpContext http, string modelId, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);

        var modelDoc = await FindVisibleModelAsync(access.TenantId, modelId, ct);
        if (modelDoc is null)
            throw new KeyLoopException("NOT_FOUND", "找不到指定的上游型号", 404);

        var auditDocs = await Audits.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                Builders<BsonDocument>.Filter.In("TargetType", new[] { "llmgw_model", "model" }),
                Builders<BsonDocument>.Filter.Eq("TargetId", modelId)))
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
            .Limit(50)
            .ToListAsync(ct);

        var items = auditDocs.Select(a => new ModelChangeEntryDto
        {
            Action = a.GetStringOrEmpty("Action"),
            Summary = KeyLoopPolicy.SummarizeModelAudit(a, revealFp),
            Actor = a.AsNullableString("ActorUsername"),
            At = a.AsNullableUtcDateTime("CreatedAt").ToIso() ?? string.Empty,
            Success = a.AsNullableBool("Success") ?? true,
        }).ToList();

        return new ModelChangesDataDto { Items = items };
    }

    // ────────────────────────── B2 保存前四步验证（只验证不保存） ──────────────────────────

    public async Task<KeyCheckResultDto> CheckApiKeyAsync(
        HttpContext http,
        string targetType,
        string targetId,
        KeyCheckRequestDto? body,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var useStored = body?.UseStoredKey == true;

        var (targetDoc, platformDoc, targetName, baseUrl, protocolOrType, storedEncrypted, authScheme, transformerType) =
            await ResolveTargetContextAsync(access.TenantId, targetType, targetId, ct);

        string candidateKey;
        if (useStored)
        {
            if (string.IsNullOrWhiteSpace(storedEncrypted))
                throw new KeyLoopException("KEY_MISSING", "当前还没有保存通讯密钥，请先填写密钥。", 400);
            var dec = GwApiKeyCrypto.Decrypt(storedEncrypted, _config);
            if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
                throw new KeyLoopException("KEY_UNREADABLE", "当前保存的密文无法解开，请重新录入新的密钥。", 409);
            candidateKey = dec.PlainText;
        }
        else
        {
            candidateKey = (body?.ApiKey ?? string.Empty).Trim();
            if (candidateKey.Length == 0)
                throw new KeyLoopException("INVALID_INPUT", "请粘贴要验证的通讯密钥。", 400);
            if (candidateKey.Length > 20000)
                throw new KeyLoopException("INVALID_INPUT", "密钥长度超出上限。", 400);
        }

        var candidateFp = KeyLoopPolicy.ComputeSafeFingerprint(candidateKey) ?? string.Empty;
        var checkId = "chk-" + Guid.NewGuid().ToString("N")[..20];
        var swTotal = Stopwatch.StartNew();

        var affectedCandidates = await LoadAffectedModelCandidatesAsync(access.TenantId, targetType, targetId, targetDoc, ct);
        var plan = KeyLoopPolicy.BuildRotationPlan(affectedCandidates);
        var orderedCandidates = KeyLoopPolicy.OrderCandidatesByUsage(affectedCandidates);
        var primaryInvokeCandidate = orderedCandidates.FirstOrDefault();

        var proxyOwnerDoc = targetType == "model" ? platformDoc : targetDoc;
        var hostLabel = TryExtractHost(baseUrl);
        var connectLabel = hostLabel is not null ? $"连接 {hostLabel}" : "连接上游";

        // Step 1 + Step 2 + Step 3：连通性、鉴权与型号清单
        var probe = await _invoker.VerifyAuthAndModelsAsync(
            tenantId: access.TenantId,
            correlationId: checkId,
            targetType: targetType,
            targetId: targetId,
            serviceName: targetName,
            protocolOrType: protocolOrType,
            baseUrl: baseUrl,
            plainKey: candidateKey,
            proxyOwnerDoc: proxyOwnerDoc,
            exchangeAuthScheme: authScheme,
            exchangeModelHint: primaryInvokeCandidate?.ModelName,
            timeoutSeconds: 15,
            ct: ct);

        var steps = new List<KeyCheckStepDto>(4);

        if (!probe.Connected)
        {
            steps.Add(new KeyCheckStepDto
            {
                Id = "connect",
                Label = connectLabel,
                State = "err",
                Result = probe.ShortText,
                ElapsedMs = probe.ElapsedMs,
                HttpStatus = probe.HttpStatus,
                Reason = probe.Reason,
                Next = probe.Next,
            });
            steps.Add(SkippedStep("auth", "鉴权与额度"));
            steps.Add(SkippedStep("models", "读取型号列表"));
            steps.Add(SkippedStep("invoke", "试调用"));

            swTotal.Stop();
            await PostCheckSideEffectsAsync(http, access, targetType, targetId, targetName, targetDoc, useStored,
                passed: false, candidateFp, failedStep: "connect", probe.HttpStatus, probe.FailureKind, probe.ShortText, swTotal.ElapsedMilliseconds);

            return new KeyCheckResultDto
            {
                CheckId = checkId,
                Passed = false,
                ElapsedMs = swTotal.ElapsedMilliseconds,
                CandidateFingerprint = candidateFp,
                Steps = steps,
                Plan = plan,
            };
        }

        steps.Add(new KeyCheckStepDto
        {
            Id = "connect",
            Label = connectLabel,
            State = "ok",
            Result = $"{probe.ElapsedMs} ms",
            ElapsedMs = probe.ElapsedMs,
            HttpStatus = probe.HttpStatus,
        });

        // 预先解析可用于 Step 4 真实试调用的型号（当上游无 /models 且先验请求体再验密钥时，也靠真实试调用最终裁定鉴权）
        BsonDocument? invokeModelDoc = null;
        string? invokeModelName = null;
        if (targetType == "model")
        {
            invokeModelDoc = targetDoc;
            invokeModelName = targetDoc.GetStringOrEmpty("ModelName");
        }
        else if (primaryInvokeCandidate is not null)
        {
            invokeModelName = primaryInvokeCandidate.ModelName;
            if (targetType == "platform")
            {
                invokeModelDoc = await FindVisibleModelAsync(access.TenantId, primaryInvokeCandidate.ModelId, ct);
            }
        }

        var deferredAuthToInvoke = !probe.AuthPassed
            && probe.AuthOrderIndeterminate
            && !string.IsNullOrWhiteSpace(invokeModelName);

        if (!probe.AuthPassed && !deferredAuthToInvoke)
        {
            steps.Add(new KeyCheckStepDto
            {
                Id = "auth",
                Label = "鉴权与额度",
                State = "err",
                Result = probe.HttpStatus?.ToString(CultureInfo.InvariantCulture) ?? probe.ShortText,
                ElapsedMs = null,
                HttpStatus = probe.HttpStatus,
                Reason = probe.Reason,
                Next = probe.Next,
            });
            steps.Add(SkippedStep("models", "读取型号列表"));
            steps.Add(SkippedStep("invoke", "试调用"));

            swTotal.Stop();
            await PostCheckSideEffectsAsync(http, access, targetType, targetId, targetName, targetDoc, useStored,
                passed: false, candidateFp, failedStep: "auth", probe.HttpStatus, probe.FailureKind, probe.ShortText, swTotal.ElapsedMilliseconds);

            return new KeyCheckResultDto
            {
                CheckId = checkId,
                Passed = false,
                ElapsedMs = swTotal.ElapsedMilliseconds,
                CandidateFingerprint = candidateFp,
                Steps = steps,
                Plan = plan,
            };
        }

        var authStepDto = new KeyCheckStepDto
        {
            Id = "auth",
            Label = "鉴权与额度",
            State = deferredAuthToInvoke ? "warn" : "ok",
            Result = deferredAuthToInvoke ? "待试调用确认" : "鉴权通过",
            HttpStatus = probe.HttpStatus,
            Reason = deferredAuthToInvoke ? probe.Reason : null,
        };
        steps.Add(authStepDto);

        // Step 3: 型号覆盖核对（部分缺失给 warn 而非 err；无列表接口的上游给 warn 并说明）
        if (probe.ModelsListUnsupported || probe.DiscoveredModelIds is null)
        {
            steps.Add(new KeyCheckStepDto
            {
                Id = "models",
                Label = "读取型号列表",
                State = "warn",
                Result = "上游无列表接口",
                Reason = targetType == "exchange"
                    ? "转接上游不提供标准型号列表接口，已跳过清单比对。"
                    : "该协议不提供标准型号列表接口，已跳过清单比对，直接通过试调用核验。",
            });
        }
        else
        {
            var discovered = probe.DiscoveredModelIds;
            if (orderedCandidates.Count == 0)
            {
                steps.Add(new KeyCheckStepDto
                {
                    Id = "models",
                    Label = "读取型号列表",
                    State = "ok",
                    Result = $"读到 {discovered.Count} 个上游型号",
                });
            }
            else
            {
                var missing = orderedCandidates.Where(c => !discovered.Contains(c.ModelName)).ToList();
                var covered = orderedCandidates.Count - missing.Count;
                if (missing.Count == 0)
                {
                    steps.Add(new KeyCheckStepDto
                    {
                        Id = "models",
                        Label = "读取型号列表",
                        State = "ok",
                        Result = $"覆盖 {covered} / {orderedCandidates.Count} 个启用型号",
                    });
                }
                else
                {
                    var sampleMissing = string.Join("、", missing.Take(3).Select(x => x.ModelName));
                    var suffix = missing.Count > 3 ? $" 等 {missing.Count} 个型号" : "";
                    steps.Add(new KeyCheckStepDto
                    {
                        Id = "models",
                        Label = "读取型号列表",
                        State = "warn",
                        Result = $"覆盖 {covered} / {orderedCandidates.Count} 个启用型号",
                        Reason = $"上游列表中未找到 {sampleMissing}{suffix}。",
                        Next = "保存后自动测试会逐一实测；未开通的型号可改用专属密钥或停用。",
                    });
                }
            }
        }

        // Step 4: 试调用（取近 7 天调用量最高的受影响启用型号；若是单型号且当前停用，仍测该型号本身）
        if (string.IsNullOrWhiteSpace(invokeModelName))
        {
            steps.Add(new KeyCheckStepDto
            {
                Id = "invoke",
                Label = "试调用",
                State = "warn",
                Result = "暂无启用型号",
                Reason = "当前这把密钥下还没有已启用的型号，已跳过推理试调用。",
                Next = "保存密钥后可从上游导入型号。",
            });

            swTotal.Stop();
            await PostCheckSideEffectsAsync(http, access, targetType, targetId, targetName, targetDoc, useStored,
                passed: true, candidateFp, failedStep: null, probe.HttpStatus, null, "验证通过", swTotal.ElapsedMilliseconds);

            return new KeyCheckResultDto
            {
                CheckId = checkId,
                Passed = true,
                ElapsedMs = swTotal.ElapsedMilliseconds,
                CandidateFingerprint = candidateFp,
                Steps = steps,
                Plan = plan,
            };
        }

        var invokeProto = invokeModelDoc?.AsNullableString("Protocol") ?? protocolOrType;
        var invokeBaseUrl = invokeModelDoc?.AsNullableString("ApiUrl") ?? baseUrl;
        var invokeTarget = new ResolvedInvokeTarget(
            TenantId: access.TenantId,
            TargetType: targetType,
            TargetId: targetId,
            TargetName: targetName,
            ProviderName: targetType == "model" ? (platformDoc?.GetStringOrEmpty("Name") ?? targetName) : targetName,
            PlatformId: targetType == "platform" ? targetId : (targetType == "model" ? targetDoc.AsNullableString("PlatformId") : null),
            Protocol: invokeProto,
            BaseUrl: invokeBaseUrl,
            EndpointPath: null,
            UpstreamModelId: invokeModelName,
            PlainApiKey: candidateKey,
            KeyFingerprint: candidateFp,
            ProxyOwnerDoc: proxyOwnerDoc,
            ModelDoc: invokeModelDoc,
            ExchangeAuthScheme: authScheme,
            ExchangeTransformerType: transformerType);

        var invokeOutcome = await _invoker.InvokeMinimalModelProbeAsync(
            invokeTarget,
            correlationId: checkId,
            requestPurpose: KeyLoopConstants.PurposeKeyVerification,
            writeRequestLog: true,
            timeoutSeconds: 18,
            ct: ct);

        if (useStored && invokeModelDoc is not null)
        {
            await SaveModelTestHistoryAsync(
                access.TenantId,
                invokeModelDoc.GetStringOrEmpty("_id"),
                trigger: "check",
                state: invokeOutcome.Passed ? "ok" : "err",
                httpStatus: invokeOutcome.HttpStatus,
                totalMs: invokeOutcome.ElapsedMs,
                requestId: invokeOutcome.RequestId,
                via: "direct",
                detail: invokeOutcome.Passed ? null : invokeOutcome.Reason);
        }

        if (!invokeOutcome.Passed)
        {
            var failedAuthByInvoke = deferredAuthToInvoke
                && (invokeOutcome.HttpStatus is 401 or 402 or 403
                    || invokeOutcome.FailureKind is "UNAUTHORIZED" or "FORBIDDEN" or "QUOTA_EXHAUSTED"
                        or "AUTH_INVALID" or "AUTH_FORBIDDEN" or "QUOTA_EXCEEDED" or "INSUFFICIENT_BALANCE");
            if (failedAuthByInvoke)
            {
                // 仅当试调用明确返回鉴权或额度拒绝时才把鉴权步骤标红，避免将超时/限流/404/5xx 误标为密钥无效
                authStepDto.State = "err";
                authStepDto.Result = invokeOutcome.HttpStatus?.ToString(CultureInfo.InvariantCulture) ?? "鉴权或额度未通过";
                authStepDto.HttpStatus = invokeOutcome.HttpStatus;
                authStepDto.Reason = invokeOutcome.Reason;
                authStepDto.Next = invokeOutcome.Next;
            }

            steps.Add(new KeyCheckStepDto
            {
                Id = "invoke",
                Label = $"试调用 {invokeModelName}",
                State = "err",
                Result = invokeOutcome.HttpStatus?.ToString(CultureInfo.InvariantCulture) ?? "失败",
                ElapsedMs = invokeOutcome.ElapsedMs,
                HttpStatus = invokeOutcome.HttpStatus,
                Reason = invokeOutcome.Reason,
                Next = invokeOutcome.Next,
            });

            swTotal.Stop();
            await PostCheckSideEffectsAsync(http, access, targetType, targetId, targetName, targetDoc, useStored,
                passed: false, candidateFp, failedStep: failedAuthByInvoke ? "auth" : "invoke", invokeOutcome.HttpStatus,
                invokeOutcome.FailureKind, invokeOutcome.Reason ?? "试调用未通过", swTotal.ElapsedMilliseconds);

            return new KeyCheckResultDto
            {
                CheckId = checkId,
                Passed = false,
                ElapsedMs = swTotal.ElapsedMilliseconds,
                CandidateFingerprint = candidateFp,
                Steps = steps,
                Plan = plan,
            };
        }

        if (deferredAuthToInvoke)
        {
            authStepDto.State = "ok";
            authStepDto.Result = "经试调用确认鉴权通过";
            authStepDto.Reason = null;
        }

        var costHint = invokeOutcome.CostUsd is > 0 ? $" · ${invokeOutcome.CostUsd.Value:0.#####}" : string.Empty;
        steps.Add(new KeyCheckStepDto
        {
            Id = "invoke",
            Label = $"试调用 {invokeModelName}",
            State = "ok",
            Result = $"{invokeOutcome.ElapsedMs} ms{costHint}",
            ElapsedMs = invokeOutcome.ElapsedMs,
            HttpStatus = invokeOutcome.HttpStatus,
        });

        swTotal.Stop();
        await PostCheckSideEffectsAsync(http, access, targetType, targetId, targetName, targetDoc, useStored,
            passed: true, candidateFp, failedStep: null, invokeOutcome.HttpStatus ?? probe.HttpStatus,
            null, "验证通过", swTotal.ElapsedMilliseconds);

        return new KeyCheckResultDto
        {
            CheckId = checkId,
            Passed = true,
            ElapsedMs = swTotal.ElapsedMilliseconds,
            CandidateFingerprint = candidateFp,
            Steps = steps,
            Plan = plan,
        };
    }

    private static KeyCheckStepDto SkippedStep(string id, string label) => new()
    {
        Id = id,
        Label = label,
        State = "skip",
        Result = "已跳过",
    };

    private async Task PostCheckSideEffectsAsync(
        HttpContext http,
        TenantAccessContext access,
        string targetType,
        string targetId,
        string targetName,
        BsonDocument targetDoc,
        bool useStoredKey,
        bool passed,
        string candidateFingerprint,
        string? failedStep,
        int? httpStatus,
        string? failureKind,
        string shortText,
        long elapsedMs)
    {
        if (useStoredKey && targetType is ("platform" or "exchange"))
        {
            await PersistKeyVerificationStateAsync(
                access.TenantId,
                targetType,
                targetId,
                targetName,
                targetDoc,
                state: passed ? "ok" : "err",
                text: passed ? "验证通过" : shortText,
                failureKind: passed ? null : failureKind,
                httpStatus: httpStatus,
                elapsedMs: elapsedMs,
                trigger: "manual",
                keyFingerprint: candidateFingerprint);
        }

        // B9：验证失败（或手动测试已存密钥）写审计，只记 candidateFingerprint，绝不含明文密钥
        if (!passed || useStoredKey)
        {
            var auditTargetType = targetType switch
            {
                "platform" => "llmgw_platform",
                "model" => "llmgw_model",
                _ => "llmgw_model_exchange",
            };
            await WriteAuditRecordAsync(
                access.TenantId,
                access.TeamIds.Count == 1 ? access.TeamIds[0] : null,
                access.UserId,
                access.Username,
                action: $"{targetType}.check_api_key",
                targetType: auditTargetType,
                targetId: targetId,
                targetName: targetName,
                success: passed,
                reason: passed ? null : shortText,
                changes: new BsonDocument
                {
                    { "candidateFingerprint", string.IsNullOrEmpty(candidateFingerprint) ? BsonNull.Value : candidateFingerprint },
                    { "useStoredKey", useStoredKey },
                    { "failedStep", (BsonValue?)failedStep ?? BsonNull.Value },
                    { "httpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
                    { "failureKind", (BsonValue?)failureKind ?? BsonNull.Value },
                    { "elapsedMs", elapsedMs },
                },
                remoteIp: http.Connection.RemoteIpAddress?.ToString(),
                userAgent: http.Request.Headers.UserAgent.ToString());
        }
    }

    // ────────────────────────── B3 + B4 替换后自动测试任务 ──────────────────────────

    public async Task<string?> TryCreateRotationTestOnSaveAsync(
        TenantAccessContext access,
        string targetType,
        string targetId,
        string? rawTestScope,
        string? oldFingerprint,
        string? newFingerprint,
        CancellationToken ct)
    {
        var scope = (rawTestScope ?? string.Empty).Trim().ToLowerInvariant();
        if (scope.Length == 0 || scope == "none") return null;
        if (scope is not ("top" or "all"))
            throw new KeyLoopException("INVALID_INPUT", "testScope 仅支持 top、all 或 none", 400);

        try
        {
            return await CreateRotationTestInternalAsync(
                access.TenantId,
                access.UserId,
                access.Username,
                targetType,
                targetId,
                scope,
                requestedModelIds: null,
                trigger: "rotation",
                oldFingerprint: oldFingerprint,
                newFingerprint: newFingerprint ?? string.Empty,
                ct: ct);
        }
        catch (KeyLoopException kex) when (string.Equals(kex.Code, "RATE_LIMITED", StringComparison.Ordinal))
        {
            // 密钥落库已完成：若租户排队配额已满，仅跳过自动测试并记录告警日志，不使已成功的密钥保存请求返回 429
            _logger.LogWarning(
                "[KeyLoop] 租户 {TenantId} 批量型号测试并发排队已达上限，跳过保存后自动测试 target={TargetType}:{TargetId}",
                access.TenantId, targetType, targetId);
            return null;
        }
    }

    public async Task ResetKeyVerificationAfterRotateAsync(
        string tenantId,
        string targetType,
        string targetId)
    {
        if (targetType is not ("platform" or "exchange")) return;
        var coll = targetType == "platform" ? GwPlatforms : GwExchanges;
        var now = DateTime.UtcNow;
        var verifyDoc = new BsonDocument
        {
            { "State", "ok" },
            { "Text", "新密钥已保存" },
            { "FailureKind", BsonNull.Value },
            { "HttpStatus", BsonNull.Value },
            { "At", now },
            { "ElapsedMs", BsonNull.Value },
            { "ConsecutiveFailures", 0 },
            { "Trigger", "rotation" },
        };
        await coll.UpdateOneAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("_id", targetId)),
            Builders<BsonDocument>.Update
                .Set("KeyVerification", verifyDoc)
                .Set("KeyVerificationLastAttemptAt", now));

        await FallbackVerifications.DeleteOneAsync(
            Builders<BsonDocument>.Filter.Eq("_id", $"{tenantId}:{targetType}:{targetId}"));

        if (targetType == "platform")
        {
            var mfb = Builders<BsonDocument>.Filter;
            var inheritedFilter = mfb.And(
                mfb.Eq("TenantId", tenantId),
                mfb.Eq("PlatformId", targetId),
                mfb.Or(
                    mfb.Exists("ApiKeyEncrypted", false),
                    mfb.Eq("ApiKeyEncrypted", BsonNull.Value),
                    mfb.Eq("ApiKeyEncrypted", string.Empty)));
            var inheritedIds = await GwModels.Find(inheritedFilter)
                .Project(Builders<BsonDocument>.Projection.Include("_id"))
                .ToListAsync();
            await GwModels.UpdateManyAsync(
                inheritedFilter,
                Builders<BsonDocument>.Update
                    .Set("ProbeCredentialEpoch", Guid.NewGuid().ToString("N"))
                    .Set("ProbeConsecutiveFailures", 0)
                    .Unset("ProbeLastRunAt")
                    .Unset("ProbeLastState"));
            foreach (var m in inheritedIds)
            {
                var mid = m.GetStringOrEmpty("_id");
                if (mid.Length > 0)
                {
                    await ResolveOpenAlertsAsync(tenantId, "model", mid, now);
                }
            }
        }

        await ResolveOpenAlertsAsync(tenantId, targetType, targetId, now);
    }

    public async Task<StartRotationTestResultDto> StartManualRotationTestAsync(
        HttpContext http,
        StartRotationTestRequestDto? body,
        CancellationToken ct)
    {
        if (body is null)
            throw new KeyLoopException("INVALID_INPUT", "请求体不能为空", 400);

        var targetType = (body.TargetType ?? string.Empty).Trim().ToLowerInvariant();
        if (targetType is not ("platform" or "model" or "exchange"))
            throw new KeyLoopException("INVALID_INPUT", "targetType 仅支持 platform、model 或 exchange", 400);

        var targetId = (body.TargetId ?? string.Empty).Trim();
        if (targetId.Length == 0)
            throw new KeyLoopException("INVALID_INPUT", "targetId 不能为空", 400);

        var scope = (body.Scope ?? "top").Trim().ToLowerInvariant();
        if (scope is not ("top" or "all" or "models"))
            throw new KeyLoopException("INVALID_INPUT", "scope 仅支持 top、all 或 models", 400);

        var access = TenantAccess.GetRequired(http);
        var (_, _, _, _, _, storedEncrypted, _, _) = await ResolveTargetContextAsync(access.TenantId, targetType, targetId, ct);
        if (string.IsNullOrWhiteSpace(storedEncrypted))
            throw new KeyLoopException("KEY_MISSING", "还没有保存可用的通讯密钥，无法发起型号测试。", 400);

        var dec = GwApiKeyCrypto.Decrypt(storedEncrypted, _config);
        if (!dec.Success)
            throw new KeyLoopException("KEY_UNREADABLE", "保存的密文无法解密，请先重新录入密钥。", 409);

        var currentFp = KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText);
        var testId = await CreateRotationTestInternalAsync(
            access.TenantId,
            access.UserId,
            access.Username,
            targetType,
            targetId,
            scope,
            body.ModelIds,
            trigger: "manual",
            oldFingerprint: null,
            newFingerprint: currentFp,
            ct: ct);

        return new StartRotationTestResultDto { RotationTestId = testId };
    }

    private async Task<string> CreateRotationTestInternalAsync(
        string tenantId,
        string actorUserId,
        string actorUsername,
        string targetType,
        string targetId,
        string scope,
        List<string>? requestedModelIds,
        string trigger,
        string? oldFingerprint,
        string? newFingerprint,
        CancellationToken ct)
    {
        var (targetDoc, _, targetName, _, _, storedEncrypted, _, _) = await ResolveTargetContextAsync(tenantId, targetType, targetId, ct);
        var currentStoredCiphertext = storedEncrypted ?? string.Empty;
        var allCandidates = await LoadAffectedModelCandidatesAsync(tenantId, targetType, targetId, targetDoc, ct);
        var ordered = KeyLoopPolicy.OrderCandidatesByUsage(allCandidates);
        var plan = KeyLoopPolicy.BuildRotationPlan(allCandidates);

        List<AffectedModelCandidate> selected;
        double? coveragePct;
        if (scope == "models")
        {
            var wanted = (requestedModelIds ?? [])
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x.Trim())
                .ToHashSet(StringComparer.Ordinal);
            if (wanted.Count == 0)
                throw new KeyLoopException("INVALID_INPUT", "指定型号测试必须传入至少一个 modelId", 400);
            if (wanted.Count > KeyLoopConstants.MaxRotationTestItems)
                throw new KeyLoopException("INVALID_INPUT", $"单次指定型号测试最多支持 {KeyLoopConstants.MaxRotationTestItems} 个型号，请分批测试。", 400);

            // 允许对未启用或任意归属该目标的指定型号重测
            selected = ordered.Where(c => wanted.Contains(c.ModelId) || wanted.Contains(c.ModelName)).ToList();
            if (selected.Count == 0 && targetType == "platform")
            {
                var allPlatformModels = await LoadVisibleModelsAsync(tenantId, ct);
                selected = allPlatformModels
                    .Where(m => m.GetStringOrEmpty("PlatformId") == targetId
                        && (wanted.Contains(m.GetStringOrEmpty("_id")) || wanted.Contains(m.GetStringOrEmpty("ModelName"))))
                    .Select(m => ToCandidate(m, 0))
                    .ToList();
            }
            if (selected.Count > KeyLoopConstants.MaxRotationTestItems)
                throw new KeyLoopException("INVALID_INPUT", $"匹配的型号数超过单次测试上限（{KeyLoopConstants.MaxRotationTestItems} 个），请缩小指定范围后分批测试。", 400);
            coveragePct = null;
        }
        else if (scope == "top")
        {
            selected = ordered.Take(KeyLoopConstants.TopScopeLimit).ToList();
            coveragePct = plan.Top.CoveragePct;
        }
        else
        {
            selected = ordered.ToList();
            coveragePct = plan.All.CoveragePct;
        }

        if (scope == "all" && selected.Count > KeyLoopConstants.MaxRotationTestItems)
        {
            selected = selected.Take(KeyLoopConstants.MaxRotationTestItems).ToList();
            if (ordered.Count > selected.Count)
            {
                var totalCalls7d = ordered.Sum(x => Math.Max(0L, x.Calls7d));
                coveragePct = totalCalls7d > 0
                    ? Math.Round(selected.Sum(x => Math.Max(0L, x.Calls7d)) * 100.0 / totalCalls7d, 1, MidpointRounding.AwayFromZero)
                    : null;
            }
        }

        var selectedModelKey = string.Join(",", selected.Select(x => x.ModelId).OrderBy(x => x, StringComparer.Ordinal));
        var normalizedNewFp = newFingerprint ?? string.Empty;
        var coverage = KeyLoopPolicy.FormatCoverageSummary(
            scope,
            selected.Count,
            coveragePct,
            scope == "all" ? ordered.Count : null);
        var testId = "rt-" + Guid.NewGuid().ToString("N")[..20];
        var itemDocs = new BsonArray(selected.Select(c => new BsonDocument
        {
            { "ModelId", c.ModelId },
            { "ModelName", c.ModelName },
            { "DisplayName", (BsonValue?)c.DisplayName ?? BsonNull.Value },
            { "State", "pending" },
            { "HttpStatus", BsonNull.Value },
            { "ElapsedMs", BsonNull.Value },
            { "CostUsd", BsonNull.Value },
            { "FailureKind", BsonNull.Value },
            { "Reason", BsonNull.Value },
            { "Next", BsonNull.Value },
            { "RequestId", BsonNull.Value },
        }));

        var isEmpty = selected.Count == 0;
        var dedupRaw = $"{targetType}|{targetId}|{scope}|{normalizedNewFp}|{currentStoredCiphertext}|{selectedModelKey}";
        var dedupHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(dedupRaw))).ToLowerInvariant();
        var dedupDocId = $"{tenantId}:dedup:{dedupHash}";
        string? reservedSlotId = null;

        await RotationEnqueueGate.WaitAsync(ct);
        try
        {
            var now = DateTime.UtcNow;

            // 轮换触发时先中止同一目标下旧密钥的所有未完成任务（含 queued 与分片让出租约的 running 任务），并原子释放其配额槽位与去重锁
            if (trigger == "rotation")
            {
                var rfb = Builders<BsonDocument>.Filter;
                var supersededFilter = rfb.And(
                    rfb.Eq("TenantId", tenantId),
                    rfb.Eq("TargetType", targetType),
                    rfb.Eq("TargetId", targetId),
                    rfb.In("Status", new[] { "queued", "running" }),
                    rfb.Or(
                        rfb.Ne("TestedCiphertext", currentStoredCiphertext),
                        rfb.Ne("NewFingerprint", normalizedNewFp)));
                var supersededIds = (await RotationTests.Find(supersededFilter)
                        .Project(Builders<BsonDocument>.Projection.Include("_id"))
                        .ToListAsync(ct))
                    .Select(d => d.GetStringOrEmpty("_id"))
                    .Where(id => id.Length > 0)
                    .ToList();

                if (supersededIds.Count > 0)
                {
                    await RotationTests.UpdateManyAsync(
                        rfb.And(rfb.Eq("TenantId", tenantId), rfb.In("_id", supersededIds)),
                        Builders<BsonDocument>.Update
                            .Set("Status", "failed")
                            .Set("FinishedAt", now)
                            .Set("FailureKind", "KEY_SUPERSEDED")
                            .Set("FailureReason", "目标密钥已再次更新，旧密钥轮换测试已中止。")
                            .Set("Coverage", "密钥已更新，本次旧测试已中止")
                            .Set("LeaseToken", BsonNull.Value)
                            .Set("LeaseUntil", BsonNull.Value)
                            .Set("UpdatedAt", now),
                        cancellationToken: ct);
                    await ReleaseRotationReservationAsync(tenantId, supersededIds);
                }
            }

            if (!isEmpty)
            {
                // 先回收该租户下对应任务已结束/失败/过期的槽位与去重锁（自愈防泄漏）
                await ReconcileStaleTenantReservationsAsync(tenantId, now, ct);

                // 1) 基于主键 _id 唯一索引的跨副本原子去重锁：相同 (Target, Scope, Key, Models) 并发提交只会有一方抢到 dedupDocId
                var claimedDedup = await TryAcquireDedupReservationAsync(dedupDocId, tenantId, testId, now, ct);
                if (!claimedDedup)
                {
                    var existingDedupDoc = await RotationSlots.Find(Builders<BsonDocument>.Filter.Eq("_id", dedupDocId)).FirstOrDefaultAsync(ct);
                    var existingTestId = existingDedupDoc?.AsNullableString("ActiveTestId");
                    if (!string.IsNullOrWhiteSpace(existingTestId))
                    {
                        var existingJob = await RotationTests.Find(
                                Builders<BsonDocument>.Filter.And(
                                    Builders<BsonDocument>.Filter.Eq("_id", existingTestId),
                                    Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                                    Builders<BsonDocument>.Filter.In("Status", new[] { "queued", "running" }),
                                    Builders<BsonDocument>.Filter.Gt("ExpiresAt", now)))
                            .FirstOrDefaultAsync(ct);
                        if (existingJob is not null)
                        {
                            _wakeupChannel.Writer.TryWrite(existingTestId);
                            return existingTestId;
                        }
                    }

                    // 旧去重锁绑定的任务刚结束：回收后重试一次抢锁
                    await RotationSlots.DeleteOneAsync(
                        Builders<BsonDocument>.Filter.And(
                            Builders<BsonDocument>.Filter.Eq("_id", dedupDocId),
                            Builders<BsonDocument>.Filter.Eq("ActiveTestId", (BsonValue?)existingTestId ?? BsonNull.Value)),
                        ct);
                    if (!await TryAcquireDedupReservationAsync(dedupDocId, tenantId, testId, now, ct))
                    {
                        var secondDoc = await RotationSlots.Find(Builders<BsonDocument>.Filter.Eq("_id", dedupDocId)).FirstOrDefaultAsync(ct);
                        var secondId = secondDoc?.AsNullableString("ActiveTestId");
                        if (!string.IsNullOrWhiteSpace(secondId))
                        {
                            _wakeupChannel.Writer.TryWrite(secondId);
                            return secondId;
                        }
                    }
                }

                // 2) 基于主键 _id ({tenantId}:slot:0..N-1) 唯一索引的跨副本原子配额槽位预留（插入任务前完成预留，工作线程绝不会看到超配任务）
                reservedSlotId = await TryAcquireTenantQuotaSlotAsync(tenantId, testId, dedupDocId, now, ct);
                if (reservedSlotId is null)
                {
                    await ReleaseRotationReservationAsync(tenantId, [testId]);
                    throw new KeyLoopException(
                        "RATE_LIMITED",
                        $"当前租户活跃批量型号测试任务已达上限（{KeyLoopConstants.MaxActiveRotationTestsPerTenant} 个），请等待完成后再试。",
                        429);
                }
            }

            var doc = new BsonDocument
            {
                { "_id", testId },
                { "TenantId", tenantId },
                { "TargetType", targetType },
                { "TargetId", targetId },
                { "TargetName", targetName },
                { "Scope", scope },
                { "Trigger", trigger },
                { "Status", isEmpty ? "finished" : "queued" },
                { "Total", selected.Count },
                { "Done", 0 },
                { "Passed", 0 },
                { "Failed", 0 },
                { "ElapsedMs", 0L },
                { "CostUsd", new BsonDecimal128(0m) },
                { "Coverage", coverage },
                { "OldFingerprint", (BsonValue?)oldFingerprint ?? BsonNull.Value },
                { "NewFingerprint", (BsonValue?)newFingerprint ?? BsonNull.Value },
                { "TestedCiphertext", currentStoredCiphertext },
                { "DedupDocId", isEmpty ? BsonNull.Value : dedupDocId },
                { "QuotaSlotId", (BsonValue?)reservedSlotId ?? BsonNull.Value },
                { "Actor", actorUsername },
                { "ActorUserId", actorUserId },
                { "StartedAt", now },
                { "FinishedAt", isEmpty ? now : BsonNull.Value },
                { "CreatedAt", now },
                { "UpdatedAt", now },
                { "ExpiresAt", now.AddDays(KeyLoopConstants.RetentionDays) },
                { "LeaseToken", BsonNull.Value },
                { "LeaseUntil", BsonNull.Value },
                { "Items", itemDocs },
            };

            try
            {
                await RotationTests.InsertOneAsync(doc, cancellationToken: ct);
            }
            catch
            {
                if (!isEmpty)
                {
                    await ReleaseRotationReservationAsync(tenantId, [testId]);
                }
                throw;
            }
        }
        finally
        {
            RotationEnqueueGate.Release();
        }

        if (!isEmpty)
        {
            _wakeupChannel.Writer.TryWrite(testId);
        }
        return testId;
    }

    public async Task<RotationTestDto> GetRotationTestAsync(HttpContext http, string id, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var now = DateTime.UtcNow;

        var doc = await RotationTests.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("_id", id),
                Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                Builders<BsonDocument>.Filter.Gt("ExpiresAt", now)))
            .FirstOrDefaultAsync(ct);

        if (doc is null)
            throw new KeyLoopException("NOT_FOUND", "找不到这次测试记录，可能已过期或已被清理。", 404);

        return MapRotationTest(doc, revealFp);
    }

    public async Task<RotationTestListDataDto> ListRotationTestsAsync(
        HttpContext http,
        string? targetType,
        string? targetId,
        int? limit,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);
        var now = DateTime.UtcNow;

        var fb = Builders<BsonDocument>.Filter;
        var filters = new List<FilterDefinition<BsonDocument>>
        {
            fb.Eq("TenantId", access.TenantId),
            fb.Gt("ExpiresAt", now),
        };
        if (!string.IsNullOrWhiteSpace(targetType))
            filters.Add(fb.Eq("TargetType", targetType.Trim().ToLowerInvariant()));
        if (!string.IsNullOrWhiteSpace(targetId))
            filters.Add(fb.Eq("TargetId", targetId.Trim()));

        var take = Math.Clamp(limit ?? 20, 1, 100);
        var docs = await RotationTests.Find(fb.And(filters))
            .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
            .Limit(take)
            .ToListAsync(ct);

        return new RotationTestListDataDto
        {
            Items = docs.Select(d => MapRotationTest(d, revealFp)).ToList(),
        };
    }

    /// <summary>
    /// 后台执行器：多实例原子租约认领与崩溃恢复，并发 <= 4，单项超时 <= 20 秒，逐项原子更新进度。
    /// </summary>
    public async Task ProcessPendingRotationTestsAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var now = DateTime.UtcNow;
            var fb = Builders<BsonDocument>.Filter;
            var claimFilter = fb.And(
                fb.In("Status", new[] { "queued", "running" }),
                fb.Gt("ExpiresAt", now),
                fb.Or(
                    fb.Exists("LeaseUntil", false),
                    fb.Eq("LeaseUntil", BsonNull.Value),
                    fb.Lt("LeaseUntil", now)));

            var leaseToken = Guid.NewGuid().ToString("N");
            var claimUpdate = Builders<BsonDocument>.Update
                .Set("Status", "running")
                .Set("LeaseToken", leaseToken)
                .Set("LeaseUntil", now.AddSeconds(60))
                .Set("UpdatedAt", now);
            var claimOptions = new FindOneAndUpdateOptions<BsonDocument>
            {
                Sort = Builders<BsonDocument>.Sort.Ascending("UpdatedAt").Ascending("CreatedAt"),
                ReturnDocument = ReturnDocument.After,
            };

            // 跨租户公平轮转：优先认领非上一轮租户的待处理任务，无其他租户排队时再继续当前租户
            BsonDocument? claimed = null;
            if (!string.IsNullOrEmpty(_lastClaimedRotationTenantId))
            {
                claimed = await RotationTests.FindOneAndUpdateAsync(
                    fb.And(claimFilter, fb.Ne("TenantId", _lastClaimedRotationTenantId)),
                    claimUpdate,
                    claimOptions,
                    stoppingToken);
            }
            claimed ??= await RotationTests.FindOneAndUpdateAsync(
                claimFilter,
                claimUpdate,
                claimOptions,
                stoppingToken);

            if (claimed is null) break;

            _lastClaimedRotationTenantId = claimed.GetStringOrEmpty("TenantId");
            await ExecuteClaimedRotationTestAsync(claimed, leaseToken, stoppingToken);
        }
    }

    private async Task ExecuteClaimedRotationTestAsync(
        BsonDocument jobDoc,
        string leaseToken,
        CancellationToken stoppingToken)
    {
        var testId = jobDoc.GetStringOrEmpty("_id");
        var tenantId = jobDoc.GetStringOrEmpty("TenantId");
        var targetType = jobDoc.GetStringOrEmpty("TargetType");
        var targetId = jobDoc.GetStringOrEmpty("TargetId");
        var startedAt = jobDoc.AsNullableUtcDateTime("StartedAt") ?? DateTime.UtcNow;

        try
        {
            var (targetDoc, platformDoc, targetName, baseUrl, protocolOrType, storedEncrypted, authScheme, transformerType) =
                await ResolveTargetContextAsync(tenantId, targetType, targetId, stoppingToken);

            // 每次分片认领时核对任务绑定的目标密文与指纹：若期间密钥已再次轮换或删除，立即将旧任务置为 failed 中止，不拿新密钥替旧任务续跑
            var expectedCipher = jobDoc.AsNullableString("TestedCiphertext");
            if (expectedCipher is not null
                && !string.Equals(expectedCipher, storedEncrypted ?? string.Empty, StringComparison.Ordinal))
            {
                await FailWholeRotationJobAsync(testId, tenantId, leaseToken, "KEY_SUPERSEDED", "目标密钥已发生变更，本次旧密钥测试已中止。");
                return;
            }

            var dec = GwApiKeyCrypto.Decrypt(storedEncrypted, _config);
            if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
            {
                await FailWholeRotationJobAsync(testId, tenantId, leaseToken, "KEY_UNREADABLE", "当前保存的密钥缺失或无法解密，测试已终止。");
                return;
            }

            var plainKey = dec.PlainText;
            var keyFp = KeyLoopPolicy.ComputeSafeFingerprint(plainKey) ?? string.Empty;
            var expectedFp = jobDoc.AsNullableString("NewFingerprint");
            if (!string.IsNullOrWhiteSpace(expectedFp)
                && !string.Equals(expectedFp, keyFp, StringComparison.Ordinal))
            {
                await FailWholeRotationJobAsync(testId, tenantId, leaseToken, "KEY_SUPERSEDED", "目标密钥已发生变更，本次旧密钥测试已中止。");
                return;
            }
            var proxyOwnerDoc = targetType == "model" ? platformDoc : targetDoc;

            var itemsArr = jobDoc.TryGetValue("Items", out var iv) && iv.IsBsonArray ? iv.AsBsonArray : new BsonArray();
            var pendingIndices = new List<(int Index, BsonDocument Item)>();
            for (var i = 0; i < itemsArr.Count; i++)
            {
                if (!itemsArr[i].IsBsonDocument) continue;
                var item = itemsArr[i].AsBsonDocument;
                var state = item.GetStringOrEmpty("State");
                if (state is "pending" or "running")
                {
                    pendingIndices.Add((i, item));
                }
            }

            var modelsById = (await LoadVisibleModelsAsync(tenantId, stoppingToken))
                .Where(m => m.GetStringOrEmpty("_id").Length > 0)
                .ToDictionary(m => m.GetStringOrEmpty("_id"), m => m, StringComparer.Ordinal);

            using var semaphore = new SemaphoreSlim(KeyLoopConstants.RotationConcurrency);
            using var writeGate = new SemaphoreSlim(1, 1);

            var doneCount = itemsArr.Count(x => x.IsBsonDocument && x.AsBsonDocument.GetStringOrEmpty("State") is "ok" or "err");
            var passedCount = itemsArr.Count(x => x.IsBsonDocument && x.AsBsonDocument.GetStringOrEmpty("State") == "ok");
            var failedCount = itemsArr.Count(x => x.IsBsonDocument && x.AsBsonDocument.GetStringOrEmpty("State") == "err");
            var initialAggCost = KeyLoopPolicy.AggregateRotationTotalCostUsd(
                itemsArr.Where(x => x.IsBsonDocument)
                    .Select(x => (x.AsBsonDocument.GetStringOrEmpty("State"), x.AsBsonDocument.AsNullableDecimal("CostUsd"))));
            var hasUnknownSucceededCost = initialAggCost is null;
            var totalCost = initialAggCost ?? 0m;

            var sliceEntries = pendingIndices.Take(KeyLoopConstants.RotationLeaseSliceItems).ToList();
            var hasMoreSlices = pendingIndices.Count > sliceEntries.Count;

            var tasks = sliceEntries.Select(async entry =>
            {
                await semaphore.WaitAsync(stoppingToken);
                try
                {
                    var idx = entry.Index;
                    var itemDoc = entry.Item;
                    var modelId = itemDoc.GetStringOrEmpty("ModelId");
                    var modelName = itemDoc.GetStringOrEmpty("ModelName");

                    // 标记该项为 running 并续租
                    await RotationTests.UpdateOneAsync(
                        Builders<BsonDocument>.Filter.And(
                            Builders<BsonDocument>.Filter.Eq("_id", testId),
                            Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
                        Builders<BsonDocument>.Update
                            .Set($"Items.{idx}.State", "running")
                            .Set("LeaseUntil", DateTime.UtcNow.AddSeconds(60))
                            .Set("UpdatedAt", DateTime.UtcNow),
                        cancellationToken: CancellationToken.None);

                    modelsById.TryGetValue(modelId, out var mDoc);
                    var itemProto = mDoc?.AsNullableString("Protocol") ?? protocolOrType;
                    var itemBaseUrl = mDoc?.AsNullableString("ApiUrl") ?? baseUrl;
                    var itemKey = plainKey;
                    var itemFp = keyFp;

                    // 若单测目标为 model 且有专属密钥，用它自己的；对 platform 测的是继承型号，用供应方密钥
                    if (targetType == "model" && mDoc is not null && !string.IsNullOrWhiteSpace(mDoc.AsNullableString("ApiKeyEncrypted")))
                    {
                        var mDec = GwApiKeyCrypto.Decrypt(mDoc.AsNullableString("ApiKeyEncrypted"), _config);
                        if (mDec.Success)
                        {
                            itemKey = mDec.PlainText;
                            itemFp = KeyLoopPolicy.ComputeSafeFingerprint(itemKey) ?? string.Empty;
                        }
                    }

                    var invokeTarget = new ResolvedInvokeTarget(
                        TenantId: tenantId,
                        TargetType: targetType,
                        TargetId: targetId,
                        TargetName: targetName,
                        ProviderName: targetType == "model" ? (platformDoc?.GetStringOrEmpty("Name") ?? targetName) : targetName,
                        PlatformId: targetType == "platform" ? targetId : mDoc?.AsNullableString("PlatformId"),
                        Protocol: itemProto,
                        BaseUrl: itemBaseUrl,
                        EndpointPath: null,
                        UpstreamModelId: modelName,
                        PlainApiKey: itemKey,
                        KeyFingerprint: itemFp,
                        ProxyOwnerDoc: proxyOwnerDoc,
                        ModelDoc: mDoc,
                        ExchangeAuthScheme: authScheme,
                        ExchangeTransformerType: transformerType);

                    var outcome = await _invoker.InvokeMinimalModelProbeAsync(
                        invokeTarget,
                        correlationId: testId,
                        requestPurpose: KeyLoopConstants.PurposeKeyVerification,
                        writeRequestLog: true,
                        timeoutSeconds: KeyLoopConstants.RotationItemTimeoutSeconds,
                        ct: stoppingToken);

                    if (mDoc is not null)
                    {
                        await SaveModelTestHistoryAsync(
                            tenantId,
                            modelId,
                            trigger: "rotation",
                            state: outcome.Passed ? "ok" : "err",
                            httpStatus: outcome.HttpStatus,
                            totalMs: outcome.ElapsedMs,
                            requestId: outcome.RequestId,
                            via: "direct",
                            detail: outcome.Passed ? null : outcome.Reason);
                    }

                    await writeGate.WaitAsync(CancellationToken.None);
                    try
                    {
                        doneCount++;
                        if (outcome.Passed)
                        {
                            passedCount++;
                            if (!outcome.CostUsd.HasValue) hasUnknownSucceededCost = true;
                        }
                        else
                        {
                            failedCount++;
                        }
                        if (outcome.CostUsd.HasValue) totalCost += outcome.CostUsd.Value;
                        var elapsedNow = Math.Max(1L, (long)(DateTime.UtcNow - startedAt).TotalMilliseconds);
                        BsonValue persistedTotalCost = hasUnknownSucceededCost
                            ? BsonNull.Value
                            : new BsonDecimal128(Math.Round(totalCost, 6));

                        var itemState = outcome.Passed ? "ok" : "err";
                        await RotationTests.UpdateOneAsync(
                            Builders<BsonDocument>.Filter.And(
                                Builders<BsonDocument>.Filter.Eq("_id", testId),
                                Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
                            Builders<BsonDocument>.Update
                                .Set($"Items.{idx}.State", itemState)
                                .Set($"Items.{idx}.HttpStatus", (BsonValue?)outcome.HttpStatus ?? BsonNull.Value)
                                .Set($"Items.{idx}.ElapsedMs", outcome.ElapsedMs)
                                .Set($"Items.{idx}.CostUsd", outcome.CostUsd.HasValue ? (BsonValue)new BsonDecimal128(outcome.CostUsd.Value) : BsonNull.Value)
                                .Set($"Items.{idx}.FailureKind", (BsonValue?)outcome.FailureKind ?? BsonNull.Value)
                                .Set($"Items.{idx}.Reason", outcome.Passed ? BsonNull.Value : (BsonValue?)outcome.Reason ?? BsonNull.Value)
                                .Set($"Items.{idx}.Next", outcome.Passed ? BsonNull.Value : (BsonValue?)outcome.Next ?? BsonNull.Value)
                                .Set($"Items.{idx}.RequestId", outcome.RequestId)
                                .Set("Done", doneCount)
                                .Set("Passed", passedCount)
                                .Set("Failed", failedCount)
                                .Set("ElapsedMs", elapsedNow)
                                .Set("CostUsd", persistedTotalCost)
                                .Set("LeaseUntil", DateTime.UtcNow.AddSeconds(60))
                                .Set("UpdatedAt", DateTime.UtcNow),
                            cancellationToken: CancellationToken.None);
                    }
                    finally
                    {
                        writeGate.Release();
                    }
                }
                finally
                {
                    semaphore.Release();
                }
            });

            await Task.WhenAll(tasks);

            if (hasMoreSlices)
            {
                // 分片协作让出工作线程：续期配额槽位与去重锁租约，释放执行租约并重新唤醒，让其他租户任务可立即插队公平执行
                var sliceNow = DateTime.UtcNow;
                await RenewRotationReservationLeaseAsync(tenantId, testId, sliceNow);
                await RotationTests.UpdateOneAsync(
                    Builders<BsonDocument>.Filter.And(
                        Builders<BsonDocument>.Filter.Eq("_id", testId),
                        Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
                    Builders<BsonDocument>.Update
                        .Set("LeaseToken", BsonNull.Value)
                        .Set("LeaseUntil", BsonNull.Value)
                        .Set("UpdatedAt", sliceNow),
                    cancellationToken: CancellationToken.None);
                _wakeupChannel.Writer.TryWrite(testId);
                return;
            }

            var finishNow = DateTime.UtcNow;
            var finalElapsed = Math.Max(1L, (long)(finishNow - startedAt).TotalMilliseconds);
            await RotationTests.UpdateOneAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("_id", testId),
                    Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
                Builders<BsonDocument>.Update
                    .Set("Status", "finished")
                    .Set("FinishedAt", finishNow)
                    .Set("ElapsedMs", finalElapsed)
                    .Set("LeaseToken", BsonNull.Value)
                    .Set("LeaseUntil", BsonNull.Value)
                    .Set("UpdatedAt", finishNow),
                cancellationToken: CancellationToken.None);
            await ReleaseRotationReservationAsync(tenantId, [testId]);

            // 同步更新平台/转接上游的 KeyVerification 并写完成审计（B9）
            if (targetType is ("platform" or "exchange") && itemsArr.Count > 0)
            {
                var allFailed = passedCount == 0 && failedCount > 0;
                await PersistKeyVerificationStateAsync(
                    tenantId, targetType, targetId, targetName, targetDoc,
                    state: allFailed ? "err" : "ok",
                    text: allFailed ? $"测试 {itemsArr.Count} 个型号全部未通过" : "验证通过",
                    failureKind: allFailed ? "ROTATION_TEST_FAILED" : null,
                    httpStatus: null,
                    elapsedMs: finalElapsed / Math.Max(1, itemsArr.Count),
                    trigger: "rotation",
                    keyFingerprint: keyFp);
            }

            await WriteAuditRecordAsync(
                tenantId,
                teamId: null,
                actorUserId: jobDoc.AsNullableString("ActorUserId"),
                actorUsername: jobDoc.AsNullableString("Actor") ?? "system",
                action: "key-rotation-test.completed",
                targetType: targetType == "platform" ? "llmgw_platform" : targetType == "model" ? "llmgw_model" : "llmgw_model_exchange",
                targetId: targetId,
                targetName: targetName,
                success: failedCount == 0,
                reason: failedCount == 0 ? null : $"测试 {itemsArr.Count} 个型号，{failedCount} 个未通过",
                changes: new BsonDocument
                {
                    { "rotationTestId", testId },
                    { "scope", jobDoc.GetStringOrEmpty("Scope") },
                    { "trigger", jobDoc.GetStringOrEmpty("Trigger") },
                    { "total", itemsArr.Count },
                    { "passed", passedCount },
                    { "failed", failedCount },
                    { "elapsedMs", finalElapsed },
                    { "newFingerprint", string.IsNullOrEmpty(keyFp) ? BsonNull.Value : keyFp },
                },
                remoteIp: null,
                userAgent: "key-rotation-worker");
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // 进程正在退出：提前释放租约，让重启后的实例或兄弟副本立即接手未完成的子项
            await RotationTests.UpdateOneAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("_id", testId),
                    Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
                Builders<BsonDocument>.Update
                    .Set("LeaseToken", BsonNull.Value)
                    .Set("LeaseUntil", BsonNull.Value),
                cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[KeyLoop] 执行轮换测试任务异常 testId={TestId}", testId);
            await FailWholeRotationJobAsync(testId, tenantId, leaseToken, "EXECUTOR_ERROR", "后台测试任务执行中断，请点击重新测试。");
        }
    }

    private async Task FailWholeRotationJobAsync(string testId, string tenantId, string leaseToken, string kind, string reason)
    {
        var now = DateTime.UtcNow;
        await RotationTests.UpdateOneAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("_id", testId),
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("LeaseToken", leaseToken)),
            Builders<BsonDocument>.Update
                .Set("Status", "failed")
                .Set("FinishedAt", now)
                .Set("FailureKind", kind)
                .Set("FailureReason", reason)
                .Set("LeaseToken", BsonNull.Value)
                .Set("LeaseUntil", BsonNull.Value)
                .Set("UpdatedAt", now),
            cancellationToken: CancellationToken.None);
        await ReleaseRotationReservationAsync(tenantId, [testId]);
    }

    private async Task<bool> TryAcquireDedupReservationAsync(
        string dedupDocId,
        string tenantId,
        string testId,
        DateTime now,
        CancellationToken ct)
    {
        var sfb = Builders<BsonDocument>.Filter;
        try
        {
            var claimed = await RotationSlots.FindOneAndUpdateAsync(
                sfb.And(
                    sfb.Eq("_id", dedupDocId),
                    sfb.Or(
                        sfb.Exists("ActiveTestId", false),
                        sfb.Eq("ActiveTestId", BsonNull.Value),
                        sfb.Eq("ActiveTestId", string.Empty),
                        sfb.Lte("SlotLeaseUntil", now))),
                Builders<BsonDocument>.Update
                    .SetOnInsert("Kind", "dedup")
                    .Set("TenantId", tenantId)
                    .Set("ActiveTestId", testId)
                    .Set("SlotLeaseUntil", now.AddMinutes(15))
                    .Set("UpdatedAt", now)
                    .Set("ExpiresAt", now.AddDays(KeyLoopConstants.RetentionDays)),
                new FindOneAndUpdateOptions<BsonDocument>
                {
                    IsUpsert = true,
                    ReturnDocument = ReturnDocument.After,
                },
                ct);
            return claimed is not null && string.Equals(claimed.AsNullableString("ActiveTestId"), testId, StringComparison.Ordinal);
        }
        catch (MongoWriteException mwx) when (mwx.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            return false;
        }
        catch (MongoCommandException mcx) when (mcx.Code == 11000)
        {
            return false;
        }
    }

    private async Task<string?> TryAcquireTenantQuotaSlotAsync(
        string tenantId,
        string testId,
        string dedupDocId,
        DateTime now,
        CancellationToken ct)
    {
        var sfb = Builders<BsonDocument>.Filter;
        for (var slotIndex = 0; slotIndex < KeyLoopConstants.MaxActiveRotationTestsPerTenant; slotIndex++)
        {
            var slotId = $"{tenantId}:slot:{slotIndex}";
            try
            {
                var claimed = await RotationSlots.FindOneAndUpdateAsync(
                    sfb.And(
                        sfb.Eq("_id", slotId),
                        sfb.Or(
                            sfb.Exists("ActiveTestId", false),
                            sfb.Eq("ActiveTestId", BsonNull.Value),
                            sfb.Eq("ActiveTestId", string.Empty),
                            sfb.Lte("SlotLeaseUntil", now))),
                    Builders<BsonDocument>.Update
                        .SetOnInsert("Kind", "slot")
                        .SetOnInsert("SlotIndex", slotIndex)
                        .Set("TenantId", tenantId)
                        .Set("ActiveTestId", testId)
                        .Set("DedupDocId", dedupDocId)
                        .Set("SlotLeaseUntil", now.AddMinutes(15))
                        .Set("UpdatedAt", now)
                        .Set("ExpiresAt", now.AddDays(KeyLoopConstants.RetentionDays)),
                    new FindOneAndUpdateOptions<BsonDocument>
                    {
                        IsUpsert = true,
                        ReturnDocument = ReturnDocument.After,
                    },
                    ct);
                if (claimed is not null && string.Equals(claimed.AsNullableString("ActiveTestId"), testId, StringComparison.Ordinal))
                {
                    return slotId;
                }
            }
            catch (MongoWriteException mwx) when (mwx.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                // 当前槽位被并发请求抢占，继续尝试下一编号槽位
            }
            catch (MongoCommandException mcx) when (mcx.Code == 11000)
            {
                // 当前槽位被并发请求抢占，继续尝试下一编号槽位
            }
        }
        return null;
    }

    private async Task ReconcileStaleTenantReservationsAsync(string tenantId, DateTime now, CancellationToken ct)
    {
        var sfb = Builders<BsonDocument>.Filter;
        var heldDocs = await RotationSlots.Find(
                sfb.And(
                    sfb.Eq("TenantId", tenantId),
                    sfb.Exists("ActiveTestId", true),
                    sfb.Nin("ActiveTestId", new BsonValue[] { BsonNull.Value, string.Empty })))
            .Project(Builders<BsonDocument>.Projection.Include("_id").Include("ActiveTestId"))
            .ToListAsync(ct);

        if (heldDocs.Count == 0) return;

        var referencedIds = heldDocs
            .Select(d => d.AsNullableString("ActiveTestId"))
            .Where(id => !string.IsNullOrWhiteSpace(id))
            .Select(id => id!)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        if (referencedIds.Count == 0) return;

        var rfb = Builders<BsonDocument>.Filter;
        var stillActiveIds = (await RotationTests.Find(
                    rfb.And(
                        rfb.Eq("TenantId", tenantId),
                        rfb.In("_id", referencedIds),
                        rfb.In("Status", new[] { "queued", "running" }),
                        rfb.Gt("ExpiresAt", now)))
                .Project(Builders<BsonDocument>.Projection.Include("_id"))
                .ToListAsync(ct))
            .Select(d => d.GetStringOrEmpty("_id"))
            .ToHashSet(StringComparer.Ordinal);

        var staleTestIds = referencedIds.Where(id => !stillActiveIds.Contains(id)).ToList();
        if (staleTestIds.Count > 0)
        {
            await ReleaseRotationReservationAsync(tenantId, staleTestIds);
        }
    }

    private async Task RenewRotationReservationLeaseAsync(string tenantId, string testId, DateTime now)
    {
        var sfb = Builders<BsonDocument>.Filter;
        await RotationSlots.UpdateManyAsync(
            sfb.And(sfb.Eq("TenantId", tenantId), sfb.Eq("ActiveTestId", testId)),
            Builders<BsonDocument>.Update
                .Set("SlotLeaseUntil", now.AddMinutes(15))
                .Set("UpdatedAt", now),
            cancellationToken: CancellationToken.None);
    }

    private async Task ReleaseRotationReservationAsync(string tenantId, IReadOnlyCollection<string> testIds)
    {
        if (testIds.Count == 0) return;
        var now = DateTime.UtcNow;
        var sfb = Builders<BsonDocument>.Filter;
        await RotationSlots.UpdateManyAsync(
            sfb.And(sfb.Eq("TenantId", tenantId), sfb.In("ActiveTestId", testIds)),
            Builders<BsonDocument>.Update
                .Set("ActiveTestId", BsonNull.Value)
                .Set("SlotLeaseUntil", now)
                .Set("UpdatedAt", now),
            cancellationToken: CancellationToken.None);
    }

    // ────────────────────────── B5 型号测试与定时探测开关 ──────────────────────────

    public async Task<ModelTestsDataDto> GetModelTestsAsync(HttpContext http, string modelId, CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var modelDoc = await FindVisibleModelAsync(access.TenantId, modelId, ct);
        if (modelDoc is null)
            throw new KeyLoopException("NOT_FOUND", "找不到指定的上游型号", 404);

        var now = DateTime.UtcNow;
        var historyDocs = await ModelTests.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
                Builders<BsonDocument>.Filter.Eq("ModelId", modelId),
                Builders<BsonDocument>.Filter.Gt("ExpiresAt", now)))
            .Sort(Builders<BsonDocument>.Sort.Descending("CreatedAt"))
            .Limit(30)
            .ToListAsync(ct);

        var items = historyDocs.Select(d => new ModelTestHistoryItemDto
        {
            Id = d.GetStringOrEmpty("_id"),
            Trigger = d.AsNullableString("Trigger") ?? "manual",
            State = d.AsNullableString("State") ?? "ok",
            HttpStatus = d.AsNullableInt("HttpStatus"),
            TotalMs = d.AsNullableLong("TotalMs"),
            At = d.AsNullableUtcDateTime("CreatedAt").ToIso() ?? string.Empty,
            RequestId = d.AsNullableString("RequestId"),
            Via = d.AsNullableString("Via"),
            Detail = d.AsNullableString("Detail"),
        }).ToList();

        var probe = BuildProbeSettings(modelDoc);
        var estimates = KeyLoopPolicy.BuildPresetEstimates(
            modelDoc.AsNullableDecimal("InputPricePerMillion"),
            modelDoc.AsNullableDecimal("OutputPricePerMillion"),
            modelDoc.AsNullableDecimal("PricePerCall"),
            modelDoc.AsNullableString("PriceCurrency"));

        return new ModelTestsDataDto
        {
            Items = items,
            Probe = probe,
            Estimates = estimates,
            RetentionDays = KeyLoopConstants.RetentionDays,
        };
    }

    public async Task<ProbeSettingsDto> SetModelProbeAsync(
        HttpContext http,
        string modelId,
        UpdateModelProbeRequestDto? body,
        CancellationToken ct)
    {
        if (body?.Enabled is null)
            throw new KeyLoopException("INVALID_INPUT", "请指定 enabled 布尔值", 400);

        var access = TenantAccess.GetRequired(http);
        var filter = Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", access.TenantId),
            Builders<BsonDocument>.Filter.Eq("_id", modelId));

        var doc = await GwModels.Find(filter).FirstOrDefaultAsync(ct);
        if (doc is null)
            throw new KeyLoopException("NOT_GW_AUTHORITY", "请先将该型号导入到网关配置，再设置定时健康探测。", 409);

        var prevEnabled = doc.AsNullableBool("ProbeEnabled") == true;
        var nextEnabled = body.Enabled.Value;
        var now = DateTime.UtcNow;

        var update = Builders<BsonDocument>.Update
            .Set("ProbeEnabled", nextEnabled)
            .Set("ProbeIntervalMinutes", KeyLoopConstants.DefaultVerifyIntervalMinutes)
            .Set("UpdatedAt", now);
        if (!nextEnabled)
        {
            update = update.Set("ProbeConsecutiveFailures", 0);
        }

        await GwModels.UpdateOneAsync(filter, update, cancellationToken: ct);
        if (!nextEnabled)
        {
            await ResolveOpenAlertsAsync(access.TenantId, "model", modelId, now);
        }

        await WriteAuditRecordAsync(
            access.TenantId,
            access.TeamIds.Count == 1 ? access.TeamIds[0] : null,
            access.UserId,
            access.Username,
            action: "model.probe.update",
            targetType: "llmgw_model",
            targetId: modelId,
            targetName: doc.AsNullableString("ModelName") ?? doc.AsNullableString("Name"),
            success: true,
            reason: null,
            changes: new BsonDocument
            {
                { "probeEnabled", new BsonDocument { { "from", prevEnabled }, { "to", nextEnabled } } },
                { "intervalMinutes", KeyLoopConstants.DefaultVerifyIntervalMinutes },
            },
            remoteIp: http.Connection.RemoteIpAddress?.ToString(),
            userAgent: http.Request.Headers.UserAgent.ToString());

        var fresh = await GwModels.Find(filter).FirstOrDefaultAsync(ct) ?? doc;
        return BuildProbeSettings(fresh);
    }

    public async Task RunModelTestSseAsync(
        HttpContext http,
        string modelId,
        ModelTestRequestDto? body,
        JsonSerializerOptions jsonOptions)
    {
        http.Response.Headers["Content-Type"] = "text/event-stream; charset=utf-8";
        http.Response.Headers["Cache-Control"] = "no-cache";
        http.Response.Headers["X-Accel-Buffering"] = "no";

        var ct = http.RequestAborted;
        async Task SendFrameAsync(object frame)
        {
            await http.Response.WriteAsync($"data: {JsonSerializer.Serialize(frame, jsonOptions)}\n\n", ct);
            await http.Response.Body.FlushAsync(ct);
        }

        var access = TenantAccess.GetRequired(http);
        var revealFp = TenantAccess.HasPermission(http.User, LlmGwPermissions.ConfigWrite);

        var via = (body?.Via ?? "direct").Trim().ToLowerInvariant();
        if (via is not ("public" or "direct"))
        {
            await SendFrameAsync(new { type = "error", code = "INVALID_VIA", message = "调用路径仅支持经公开模型（public）或直连上游（direct）。" });
            return;
        }

        var preset = (body?.Preset ?? "minimal").Trim().ToLowerInvariant();
        var message = (body?.Message ?? string.Empty).Trim();
        if (message.Length == 0)
        {
            await SendFrameAsync(new { type = "error", code = "EMPTY_MESSAGE", message = "测试消息不能为空。" });
            return;
        }
        if (message.Length > 4000)
        {
            await SendFrameAsync(new { type = "error", code = "MESSAGE_TOO_LONG", message = "测试消息不能超过 4000 字符。" });
            return;
        }

        var modelDoc = await FindVisibleModelAsync(access.TenantId, modelId, ct);
        if (modelDoc is null)
        {
            await SendFrameAsync(new { type = "error", code = "NOT_FOUND", message = "找不到该型号，请刷新页面后重试。" });
            return;
        }

        var (presetSupported, presetErrCode, presetErrMsg) = KeyLoopPolicy.ValidateModelPreset(modelDoc, preset);
        if (!presetSupported)
        {
            await SendFrameAsync(new { type = "error", code = presetErrCode ?? "PRESET_UNSUPPORTED", message = presetErrMsg ?? "该型号不支持所选预设。" });
            return;
        }

        ResolvedInvokeTarget invokeTarget;
        string routeLabel;
        try
        {
            (invokeTarget, routeLabel) = await ResolveModelTestTargetAsync(access.TenantId, modelDoc, via, ct);
        }
        catch (KeyLoopException kex)
        {
            await SendFrameAsync(new { type = "error", code = kex.Code, message = kex.Message });
            return;
        }

        var testId = "mt-" + Guid.NewGuid().ToString("N")[..20];
        var previewReqId = "klmt-" + Guid.NewGuid().ToString("N")[..20];
        var visibleFp = revealFp ? invokeTarget.KeyFingerprint : null;

        await SendFrameAsync(new
        {
            type = "start",
            requestId = previewReqId,
            route = routeLabel,
            keyFingerprint = visibleFp,
        });

        var outcome = await _invoker.InvokeStreamingModelTestAsync(
            invokeTarget,
            correlationId: testId,
            preset: preset,
            userMessage: message,
            onDelta: async piece =>
            {
                if (!string.IsNullOrEmpty(piece))
                {
                    await SendFrameAsync(new { type = "delta", text = piece });
                }
            },
            timeoutSeconds: 45,
            ct: ct,
            requestId: previewReqId);

        var now = DateTime.UtcNow;
        var resultDto = new ModelTestResultDto
        {
            Id = testId,
            RequestId = outcome.RequestId,
            State = outcome.Passed ? "ok" : "err",
            HttpStatus = outcome.HttpStatus,
            FirstTokenMs = outcome.FirstTokenMs,
            TotalMs = outcome.ElapsedMs,
            InputTokens = outcome.InputTokens,
            OutputTokens = outcome.OutputTokens,
            CostUsd = outcome.CostUsd,
            Text = outcome.Text,
            KeyFingerprint = visibleFp,
            Route = routeLabel,
            Via = via,
            Preset = preset,
            FailureKind = outcome.FailureKind,
            Reason = outcome.Passed ? null : outcome.Reason,
            At = ((DateTime?)now).ToIso()!,
        };

        await SaveModelTestHistoryAsync(
            access.TenantId,
            modelId,
            trigger: "manual",
            state: resultDto.State,
            httpStatus: resultDto.HttpStatus,
            totalMs: resultDto.TotalMs,
            requestId: resultDto.RequestId,
            via: via,
            detail: outcome.Passed ? null : outcome.Reason,
            explicitId: testId);

        await SendFrameAsync(new
        {
            type = "done",
            result = resultDto,
        });
    }

    private async Task<(ResolvedInvokeTarget Target, string RouteLabel)> ResolveModelTestTargetAsync(
        string tenantId,
        BsonDocument modelDoc,
        string via,
        CancellationToken ct)
    {
        var modelId = modelDoc.GetStringOrEmpty("_id");
        if (via == "direct")
        {
            var platformId = modelDoc.GetStringOrEmpty("PlatformId");
            var platformDoc = platformId.Length > 0 ? await FindVisiblePlatformAsync(tenantId, platformId, ct) : null;
            var providerName = platformDoc?.GetStringOrEmpty("Name") is { Length: > 0 } pn ? pn : "未知供应方";

            var (plainKey, keyFp) = await ResolveModelEffectiveKeyAsync(tenantId, modelDoc, platformDoc, preloadedPocketGroups: null, ct);
            var baseUrl = modelDoc.AsNullableString("ApiUrl") ?? platformDoc?.AsNullableString("ApiUrl") ?? string.Empty;
            var proto = modelDoc.AsNullableString("Protocol") ?? platformDoc?.AsNullableString("PlatformType") ?? "openai";
            var upstreamModel = modelDoc.GetStringOrEmpty("ModelName");

            var target = new ResolvedInvokeTarget(
                TenantId: tenantId,
                TargetType: "model",
                TargetId: modelId,
                TargetName: upstreamModel,
                ProviderName: providerName,
                PlatformId: platformId.Length > 0 ? platformId : null,
                Protocol: proto,
                BaseUrl: baseUrl,
                EndpointPath: null,
                UpstreamModelId: upstreamModel,
                PlainApiKey: plainKey,
                KeyFingerprint: keyFp,
                ProxyOwnerDoc: platformDoc,
                ModelDoc: modelDoc);

            return (target, $"直连 {providerName}");
        }

        // via == "public": 按引用该型号的公开模型及其真实路由队列选择可用线路
        var refOfferings = await GwOfferings.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("TargetKind", "model"),
                Builders<BsonDocument>.Filter.Eq("TargetId", modelId),
                Builders<BsonDocument>.Filter.Not(Builders<BsonDocument>.Filter.Exists("SupersededByOfferingId"))))
            .ToListAsync(ct);

        if (refOfferings.Count == 0)
            throw new KeyLoopException("NO_PUBLIC_MODEL", "还没有公开模型引用这个型号，请切换为「直连上游」测试。", 409);

        var logicalIds = refOfferings.Select(o => o.GetStringOrEmpty("LogicalModelId")).Where(x => x.Length > 0).Distinct().ToList();
        var logicalDocs = await GwLogicalModels.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.In("_id", logicalIds)))
            .ToListAsync(ct);

        var chosenLogical = logicalDocs
            .OrderByDescending(l => l.AsNullableBool("Enabled") ?? true)
            .ThenBy(l => l.AsNullableInt("DisplayOrder") ?? 100)
            .FirstOrDefault();

        if (chosenLogical is null)
            throw new KeyLoopException("NO_PUBLIC_MODEL", "引用的公开模型不存在，请刷新后重试。", 404);
        if ((chosenLogical.AsNullableBool("Enabled") ?? true) == false)
            throw new KeyLoopException("PUBLIC_MODEL_DISABLED", $"公开模型 {chosenLogical.GetStringOrEmpty("PublicId")} 当前已停用，请先启用或改选「直连上游」。", 409);

        var chosenLogicalId = chosenLogical.GetStringOrEmpty("_id");
        var publicId = chosenLogical.GetStringOrEmpty("PublicId");
        var allOfferingsOfLogical = await GwOfferings.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("LogicalModelId", chosenLogicalId),
                Builders<BsonDocument>.Filter.Not(Builders<BsonDocument>.Filter.Exists("SupersededByOfferingId"))))
            .ToListAsync(ct);

        var allModels = (await LoadVisibleModelsAsync(tenantId, ct))
            .Where(m => m.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(m => m.GetStringOrEmpty("_id"), m => m, StringComparer.Ordinal);
        var allPlatforms = (await LoadVisiblePlatformsAsync(tenantId, ct))
            .Where(p => p.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(p => p.GetStringOrEmpty("_id"), p => p, StringComparer.Ordinal);
        var allExchanges = (await LoadVisibleExchangesAsync(tenantId, ct))
            .Where(e => e.GetStringOrEmpty("_id").Length > 0)
            .ToDictionary(e => e.GetStringOrEmpty("_id"), e => e, StringComparer.Ordinal);
        var allPocketGroups = await GwPocketGroups
            .Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .ToListAsync(ct);
        var nowUtc = DateTime.UtcNow;

        bool IsOfferingTargetUsable(BsonDocument off)
        {
            var tKind = off.AsNullableString("TargetKind") ?? "model";
            var tId = off.GetStringOrEmpty("TargetId");
            if (string.Equals(tKind, "exchange", StringComparison.OrdinalIgnoreCase))
            {
                return allExchanges.TryGetValue(tId, out var ex)
                    && ex.AsNullableBool("Enabled") == true
                    && ExchangeAliasPolicy.Declares(ex, ExchangeAliasPolicy.EffectiveAlias(ex, off.AsNullableString("UpstreamModelId")));
            }
            if (!allModels.TryGetValue(tId, out var m) || m.AsNullableBool("Enabled") != true) return false;
            var pId = m.GetStringOrEmpty("PlatformId");
            if (pId.Length == 0 || !allPlatforms.TryGetValue(pId, out var p) || p.AsNullableBool("Enabled") != true)
                return false;
            var pocketSel = TrySelectPocketGroupKey(m, pId, allPocketGroups, nowUtc);
            if (pocketSel.HasPocketGroup && string.IsNullOrWhiteSpace(pocketSel.PlainKey))
                return false;
            return true;
        }

        var strategy = chosenLogical.AsNullableString("RoutingStrategy") ?? "priority";
        var candidates = allOfferingsOfLogical.Select(o => new CallTracePlanner.RouteCandidate(
            o.GetStringOrEmpty("_id"),
            o.AsNullableInt("Priority") ?? 100,
            o.AsNullableInt("Weight") ?? 100,
            o.AsNullableInt("HealthStatus") ?? 0,
            o.AsNullableBool("Enabled") ?? true,
            IsOfferingTargetUsable(o),
            o.TryGetValue("AvgLatencyMs", out var latVal) && latVal.IsNumeric ? latVal.ToInt64() : null)).ToList();

        var queue = CallTracePlanner.QueueByStrategy(candidates, strategy, 0);
        if (queue.Count == 0)
            throw new KeyLoopException("PUBLIC_ROUTE_UNAVAILABLE", $"公开模型 {publicId} 当前没有可用的启用线路（可能线路、型号或供应方已停用），请改选「直连上游」测试。", 409);

        var selectedOffering = allOfferingsOfLogical.First(o => o.GetStringOrEmpty("_id") == queue[0].Id);
        var targetKind = selectedOffering.AsNullableString("TargetKind") ?? "model";
        var selectedTargetId = selectedOffering.GetStringOrEmpty("TargetId");

        if (string.Equals(targetKind, "exchange", StringComparison.OrdinalIgnoreCase))
        {
            var exDoc = allExchanges[selectedTargetId];
            var exName = exDoc.GetStringOrEmpty("Name");
            var exEnc = exDoc.AsNullableString("TargetApiKeyEncrypted");
            var exDec = GwApiKeyCrypto.Decrypt(exEnc, _config);
            if (!exDec.Success || string.IsNullOrWhiteSpace(exDec.PlainText))
                throw new KeyLoopException("KEY_UNREADABLE", $"公开模型命中的转接上游 {exName} 未配置或无法解密密钥。", 409);

            var alias = ExchangeAliasPolicy.EffectiveAlias(exDoc, selectedOffering.AsNullableString("UpstreamModelId"));
            var exTarget = new ResolvedInvokeTarget(
                TenantId: tenantId,
                TargetType: "exchange",
                TargetId: selectedTargetId,
                TargetName: exName,
                ProviderName: exName,
                PlatformId: null,
                Protocol: selectedOffering.AsNullableString("Protocol") ?? exDoc.AsNullableString("TransformerType") ?? "passthrough",
                BaseUrl: exDoc.GetStringOrEmpty("TargetUrl"),
                EndpointPath: selectedOffering.AsNullableString("EndpointPath"),
                UpstreamModelId: string.IsNullOrWhiteSpace(alias) ? modelDoc.GetStringOrEmpty("ModelName") : alias,
                PlainApiKey: exDec.PlainText,
                KeyFingerprint: KeyLoopPolicy.ComputeSafeFingerprint(exDec.PlainText) ?? string.Empty,
                ProxyOwnerDoc: exDoc,
                ModelDoc: modelDoc,
                LogicalModelId: chosenLogicalId,
                LogicalModelPublicId: publicId,
                OfferingId: selectedOffering.GetStringOrEmpty("_id"),
                OfferingTargetKind: "exchange",
                ExchangeAuthScheme: exDoc.AsNullableString("TargetAuthScheme"),
                ExchangeTransformerType: exDoc.AsNullableString("TransformerType"));

            return (exTarget, $"{publicId} → {exName}");
        }

        var hitModel = allModels[selectedTargetId];
        var hitPlatformId = hitModel.GetStringOrEmpty("PlatformId");
        allPlatforms.TryGetValue(hitPlatformId, out var hitPlatform);
        var hitProviderName = hitPlatform?.GetStringOrEmpty("Name") is { Length: > 0 } hpn ? hpn : "未知供应方";
        var (hitKey, hitFp) = await ResolveModelEffectiveKeyAsync(tenantId, hitModel, hitPlatform, allPocketGroups, ct);
        var hitUpstreamModel = selectedOffering.AsNullableString("UpstreamModelId") is { Length: > 0 } um
            ? um
            : hitModel.GetStringOrEmpty("ModelName");
        var hitProto = selectedOffering.AsNullableString("Protocol")
            ?? hitModel.AsNullableString("Protocol")
            ?? hitPlatform?.AsNullableString("PlatformType")
            ?? "openai";
        var hitBaseUrl = hitModel.AsNullableString("ApiUrl") ?? hitPlatform?.AsNullableString("ApiUrl") ?? string.Empty;

        var routeTarget = new ResolvedInvokeTarget(
            TenantId: tenantId,
            TargetType: "model",
            TargetId: selectedTargetId,
            TargetName: hitUpstreamModel,
            ProviderName: hitProviderName,
            PlatformId: hitPlatformId,
            Protocol: hitProto,
            BaseUrl: hitBaseUrl,
            EndpointPath: selectedOffering.AsNullableString("EndpointPath"),
            UpstreamModelId: hitUpstreamModel,
            PlainApiKey: hitKey,
            KeyFingerprint: hitFp,
            ProxyOwnerDoc: hitPlatform,
            ModelDoc: hitModel,
            LogicalModelId: chosenLogicalId,
            LogicalModelPublicId: publicId,
            OfferingId: selectedOffering.GetStringOrEmpty("_id"),
            OfferingTargetKind: "model");

        return (routeTarget, $"{publicId} → {hitProviderName}");
    }

    private sealed record PocketGroupKeySelection(
        bool HasPocketGroup,
        bool GroupDisabled,
        bool HasUnreadableSlot,
        string? PlainKey,
        string? Fingerprint,
        string GroupName);

    private PocketGroupKeySelection TrySelectPocketGroupKey(
        BsonDocument modelDoc,
        string? platformId,
        IReadOnlyList<BsonDocument> tenantPocketGroups,
        DateTime nowUtc)
    {
        var explicitPgId = modelDoc.AsNullableString("PocketGroupId");
        BsonDocument? pocketGroup = null;

        if (!string.IsNullOrWhiteSpace(explicitPgId))
        {
            var targetPgId = explicitPgId.Trim();
            pocketGroup = tenantPocketGroups.FirstOrDefault(g =>
                string.Equals(g.GetStringOrEmpty("_id"), targetPgId, StringComparison.Ordinal));
        }
        else if (string.IsNullOrWhiteSpace(modelDoc.AsNullableString("ApiKeyEncrypted"))
                 && !string.IsNullOrWhiteSpace(platformId))
        {
            pocketGroup = tenantPocketGroups.FirstOrDefault(g =>
                string.Equals(g.GetStringOrEmpty("PlatformId"), platformId, StringComparison.Ordinal)
                && (g.AsNullableBool("IsDefault") ?? false)
                && (g.AsNullableBool("Enabled") ?? true));
        }

        if (pocketGroup is null
            || !pocketGroup.TryGetValue("Pockets", out var pv)
            || !pv.IsBsonArray
            || pv.AsBsonArray.Count == 0)
        {
            return new PocketGroupKeySelection(false, false, false, null, null, string.Empty);
        }

        var groupName = pocketGroup.GetStringOrEmpty("Name");
        if ((pocketGroup.AsNullableBool("Enabled") ?? true) == false)
        {
            return new PocketGroupKeySelection(true, true, false, null, null, groupName);
        }

        var anyUnreadable = false;
        var slotDocs = pv.AsBsonArray
            .Where(x => x.IsBsonDocument)
            .Select(x => x.AsBsonDocument)
            .OrderBy(x => x.AsNullableInt("Slot") ?? 99);

        foreach (var slotDoc in slotDocs)
        {
            var slot = slotDoc.AsNullableInt("Slot") ?? 0;
            var encrypted = slotDoc.AsNullableString("ApiKeyEncrypted");
            var state = slotDoc.AsNullableString("State");
            var nextRefill = slotDoc.AsNullableUtcDateTime("NextRefillAt");
            if (!PrdAgent.LlmGw.KeyPockets.PocketSchedulePolicy.IsPocketEligible(slot, encrypted, state, nextRefill, nowUtc, out _))
                continue;

            var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
            if (dec.Success && !string.IsNullOrWhiteSpace(dec.PlainText))
            {
                var fp = KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText)
                         ?? slotDoc.AsNullableString("KeyFingerprint")
                         ?? string.Empty;
                return new PocketGroupKeySelection(true, false, false, dec.PlainText, fp, groupName);
            }
            anyUnreadable = true;
        }

        return new PocketGroupKeySelection(true, false, anyUnreadable, null, null, groupName);
    }

    private async Task<(string PlainKey, string Fingerprint)> ResolveModelEffectiveKeyAsync(
        string tenantId,
        BsonDocument modelDoc,
        BsonDocument? platformDoc,
        IReadOnlyList<BsonDocument>? preloadedPocketGroups,
        CancellationToken ct)
    {
        var pocketGroups = preloadedPocketGroups
            ?? await GwPocketGroups.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId)).ToListAsync(ct);
        var platformId = modelDoc.AsNullableString("PlatformId") ?? platformDoc?.AsNullableString("_id");
        var pocketSel = TrySelectPocketGroupKey(modelDoc, platformId, pocketGroups, DateTime.UtcNow);
        if (pocketSel.HasPocketGroup)
        {
            if (!string.IsNullOrWhiteSpace(pocketSel.PlainKey))
                return (pocketSel.PlainKey!, pocketSel.Fingerprint ?? string.Empty);
            if (pocketSel.GroupDisabled)
                throw new KeyLoopException("POCKET_GROUP_DISABLED", $"该型号绑定的额度口袋组「{pocketSel.GroupName}」当前已停用，请先启用或改绑其他口袋组。", 409);
            if (pocketSel.HasUnreadableSlot)
                throw new KeyLoopException("KEY_UNREADABLE", $"额度口袋组「{pocketSel.GroupName}」中的可用口袋密钥无法解密，请重新录入密钥。", 409);
            throw new KeyLoopException("POCKET_GROUP_EXHAUSTED", $"额度口袋组「{pocketSel.GroupName}」当前所有口袋均处于耗尽等待充值状态，请等待财务充值或手动确认恢复。", 409);
        }

        var ownEnc = modelDoc.AsNullableString("ApiKeyEncrypted");
        if (!string.IsNullOrWhiteSpace(ownEnc))
        {
            var dec = GwApiKeyCrypto.Decrypt(ownEnc, _config);
            if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
                throw new KeyLoopException("KEY_UNREADABLE", "该型号的专属密钥无法解密，请先重新录入专属密钥。", 409);
            return (dec.PlainText, KeyLoopPolicy.ComputeSafeFingerprint(dec.PlainText) ?? string.Empty);
        }

        var platEnc = platformDoc?.AsNullableString("ApiKeyEncrypted");
        if (string.IsNullOrWhiteSpace(platEnc))
            throw new KeyLoopException("KEY_MISSING", "该型号未配置专属密钥或额度口袋组，且所属供应方尚未填写通讯密钥。", 400);

        var pDec = GwApiKeyCrypto.Decrypt(platEnc, _config);
        if (!pDec.Success || string.IsNullOrWhiteSpace(pDec.PlainText))
            throw new KeyLoopException("KEY_UNREADABLE", "所属供应方的通讯密钥无法解密，请先到供应方页重新录入。", 409);

        return (pDec.PlainText, KeyLoopPolicy.ComputeSafeFingerprint(pDec.PlainText) ?? string.Empty);
    }

    // ────────────────────────── B6 立即验证与后台 30 分钟定时验证 ──────────────────────────

    public async Task<ProviderKeyOverviewDataDto> VerifyProvidersNowAsync(
        HttpContext http,
        VerifyProvidersRequestDto? body,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var tenantGate = TenantProviderVerifyGates.GetOrAdd(access.TenantId, _ => new SemaphoreSlim(1, 1));
        if (!tenantGate.Wait(0))
        {
            throw new KeyLoopException("VERIFY_IN_PROGRESS", "当前租户已有批量密钥验证正在执行，请稍候完成后再试。", 429);
        }

        try
        {
            var platforms = await LoadVisiblePlatformsAsync(access.TenantId, ct);

            var wantedIds = (body?.PlatformIds ?? [])
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x.Trim())
                .ToHashSet(StringComparer.Ordinal);

            if (wantedIds.Count > MaxManualVerifyTargets)
            {
                throw new KeyLoopException("TOO_MANY_TARGETS", $"单次批量密钥验证最多支持 {MaxManualVerifyTargets} 个供应方。", 400);
            }

            var targets = (wantedIds.Count > 0
                    ? platforms.Where(p => wantedIds.Contains(p.GetStringOrEmpty("_id")))
                    : platforms.Where(p => !string.IsNullOrWhiteSpace(p.AsNullableString("ApiKeyEncrypted"))))
                .Take(MaxManualVerifyTargets)
                .ToList();

            var verifyRunId = "vrun-" + Guid.NewGuid().ToString("N")[..16];
            using var sem = new SemaphoreSlim(KeyLoopConstants.RotationConcurrency);
            var tasks = targets.Select(async pDoc =>
            {
                await sem.WaitAsync(ct);
                try
                {
                    await VerifySingleUpstreamDocumentAsync(access.TenantId, "platform", pDoc, "manual", verifyRunId, ct);
                }
                finally
                {
                    sem.Release();
                }
            });
            await Task.WhenAll(tasks);

            await WriteAuditRecordAsync(
                access.TenantId,
                access.TeamIds.Count == 1 ? access.TeamIds[0] : null,
                access.UserId,
                access.Username,
                action: "platform.verify_keys",
                targetType: "llmgw_platform",
                targetId: wantedIds.Count == 1 ? wantedIds.First() : "batch",
                targetName: "批量密钥验证",
                success: true,
                reason: null,
                changes: new BsonDocument
                {
                    { "verifiedCount", targets.Count },
                    { "correlationId", verifyRunId },
                },
                remoteIp: http.Connection.RemoteIpAddress?.ToString(),
                userAgent: http.Request.Headers.UserAgent.ToString());

            return await GetProviderKeyOverviewAsync(http, ct);
        }
        finally
        {
            tenantGate.Release();
        }
    }

    public async Task RunScheduledVerificationTickAsync(CancellationToken stoppingToken)
    {
        var now = DateTime.UtcNow;
        var dueBefore = now.AddMinutes(-KeyLoopConstants.DefaultVerifyIntervalMinutes);
        var tickCorrelation = "sched-" + now.ToString("yyyyMMddHHmm", CultureInfo.InvariantCulture);

        // 1. 供应方（已配置密钥且启用）每 30 分钟连接 + 鉴权验证（零推理费用）
        await RunScheduledCollectionVerifyAsync(GwPlatforms, "platform", "ApiKeyEncrypted", now, dueBefore, tickCorrelation, stoppingToken);

        // 2. 转接上游（已配置密钥且启用）每 30 分钟连接 + 鉴权验证（零推理费用）
        await RunScheduledCollectionVerifyAsync(GwExchanges, "exchange", "TargetApiKeyEncrypted", now, dueBefore, tickCorrelation, stoppingToken);

        // 3. 型号定时探测：严格只对 ProbeEnabled == true 且 Enabled != false 的型号每 30 分钟发一次最小请求
        await RunScheduledModelProbesAsync(now, dueBefore, tickCorrelation, stoppingToken);

        // 4. 兜底清理已到 30 天保留期的测试记录与脱敏证据（不依赖 DDL TTL 是否已由 DBA 执行）
        await PurgeExpiredRetentionDocumentsAsync(now, stoppingToken);
    }

    private async Task RunScheduledCollectionVerifyAsync(
        IMongoCollection<BsonDocument> collection,
        string targetType,
        string encryptedField,
        DateTime now,
        DateTime dueBefore,
        string correlationId,
        CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var filter = fb.And(
            fb.Ne("Enabled", false),
            fb.Exists(encryptedField, true),
            fb.Nin(encryptedField, new BsonValue[] { BsonNull.Value, "" }),
            fb.Or(
                fb.Exists("KeyVerification.At", false),
                fb.Lt("KeyVerification.At", dueBefore)),
            fb.Or(
                fb.Exists("KeyVerificationLastAttemptAt", false),
                fb.Eq("KeyVerificationLastAttemptAt", BsonNull.Value),
                fb.Lt("KeyVerificationLastAttemptAt", dueBefore)),
            fb.Or(
                fb.Exists("KeyVerificationLeaseUntil", false),
                fb.Eq("KeyVerificationLeaseUntil", BsonNull.Value),
                fb.Lt("KeyVerificationLeaseUntil", now)));

        var dueDocs = await collection.Find(filter).Limit(15).ToListAsync(ct);
        foreach (var snapshot in dueDocs)
        {
            ct.ThrowIfCancellationRequested();
            var id = snapshot.GetStringOrEmpty("_id");
            var tenantId = snapshot.GetStringOrEmpty("TenantId");
            if (id.Length == 0 || tenantId.Length == 0) continue;

            var name = snapshot.AsNullableString("Name") ?? string.Empty;
            if (name.StartsWith("stub-", StringComparison.OrdinalIgnoreCase)) continue;

            var claimed = await collection.FindOneAndUpdateAsync(
                fb.And(filter, fb.Eq("_id", id), fb.Eq("TenantId", tenantId)),
                Builders<BsonDocument>.Update.Set("KeyVerificationLeaseUntil", DateTime.UtcNow.AddMinutes(3)),
                new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After },
                ct);

            if (claimed is null) continue;

            try
            {
                await VerifySingleUpstreamDocumentAsync(tenantId, targetType, claimed, "schedule", correlationId, ct);
            }
            finally
            {
                await collection.UpdateOneAsync(
                    fb.And(fb.Eq("_id", id), fb.Eq("TenantId", tenantId)),
                    Builders<BsonDocument>.Update.Unset("KeyVerificationLeaseUntil"),
                    cancellationToken: CancellationToken.None);
            }
        }
    }

    private async Task VerifySingleUpstreamDocumentAsync(
        string tenantId,
        string targetType,
        BsonDocument doc,
        string trigger,
        string correlationId,
        CancellationToken ct)
    {
        var id = doc.GetStringOrEmpty("_id");
        var name = doc.AsNullableString("Name") ?? id;
        var encField = targetType == "exchange" ? "TargetApiKeyEncrypted" : "ApiKeyEncrypted";
        var encrypted = doc.AsNullableString(encField);

        if (string.IsNullOrWhiteSpace(encrypted))
        {
            await PersistKeyVerificationStateAsync(tenantId, targetType, id, name, doc,
                "missing", "未配置密钥", null, null, null, trigger, null);
            return;
        }

        var dec = GwApiKeyCrypto.Decrypt(encrypted, _config);
        if (!dec.Success || string.IsNullOrWhiteSpace(dec.PlainText))
        {
            await PersistKeyVerificationStateAsync(tenantId, targetType, id, name, doc,
                "unreadable", "密钥无法解密", "KEY_UNREADABLE", null, null, trigger, null);
            return;
        }

        var plainKey = dec.PlainText;
        var fp = KeyLoopPolicy.ComputeSafeFingerprint(plainKey);
        var baseUrl = doc.GetStringOrEmpty(targetType == "exchange" ? "TargetUrl" : "ApiUrl");
        var proto = targetType == "exchange"
            ? (doc.AsNullableString("TransformerType") ?? "passthrough")
            : (doc.AsNullableString("PlatformType") ?? "openai");
        var authScheme = targetType == "exchange" ? doc.AsNullableString("TargetAuthScheme") : null;
        string? modelHint = null;
        if (targetType == "exchange" && doc.TryGetValue("Models", out var mv) && mv.IsBsonArray)
        {
            modelHint = mv.AsBsonArray.OfType<BsonDocument>().Select(x => x.AsNullableString("ModelId")).FirstOrDefault(x => !string.IsNullOrWhiteSpace(x));
        }

        var outcome = await _invoker.VerifyAuthAndModelsAsync(
            tenantId, correlationId, targetType, id, name, proto, baseUrl,
            plainKey, doc, authScheme, modelHint, timeoutSeconds: 15, ct: ct);

        if (outcome.AuthOrderIndeterminate)
        {
            // 上游不提供 GET /models 且先校验请求体：独立推进最近尝试时间以免每分钟重复巡检饥饿其他目标，同时不谎报通过也不误增连续失败告警
            await RecordIndeterminateKeyVerificationAttemptAsync(
                tenantId, targetType, id, doc, outcome, trigger);
            return;
        }

        var passed = outcome.Connected && outcome.AuthPassed;
        await PersistKeyVerificationStateAsync(
            tenantId, targetType, id, name, doc,
            state: passed ? "ok" : "err",
            text: passed ? "验证通过" : outcome.ShortText,
            failureKind: passed ? null : outcome.FailureKind,
            httpStatus: outcome.HttpStatus,
            elapsedMs: outcome.ElapsedMs,
            trigger: trigger,
            keyFingerprint: fp);
    }

    private async Task RecordIndeterminateKeyVerificationAttemptAsync(
        string tenantId,
        string targetType,
        string targetId,
        BsonDocument currentDoc,
        AuthProbeOutcome outcome,
        string trigger)
    {
        var encryptedField = targetType == "exchange" ? "TargetApiKeyEncrypted" : "ApiKeyEncrypted";
        var testedCiphertext = currentDoc.AsNullableString(encryptedField) ?? string.Empty;

        var latestDoc = targetType == "exchange"
            ? await FindVisibleExchangeAsync(tenantId, targetId, CancellationToken.None)
            : await FindVisiblePlatformAsync(tenantId, targetId, CancellationToken.None);
        if (latestDoc is null)
        {
            return;
        }
        var currentCiphertext = latestDoc.AsNullableString(encryptedField) ?? string.Empty;
        if (!string.Equals(currentCiphertext, testedCiphertext, StringComparison.Ordinal))
        {
            return;
        }

        var now = DateTime.UtcNow;
        var prevSub = ReadVerificationSubDoc(latestDoc);
        var prevState = prevSub?.AsNullableString("State");
        var prevFailures = prevSub?.AsNullableInt("ConsecutiveFailures") ?? 0;

        // 尚未验证过、之前也是 unknown，或用户手动点击「立即验证」且当前不处于连续失败告警态时，
        // 更新可见状态为 unknown（说明需结合型号试调用确认），但不增加连续失败次数、不谎报通过、也不误消告警
        BsonDocument? nextSubDoc = null;
        if (prevSub is null || prevState == "unknown" || (trigger == "manual" && prevState is not ("err" or "unreadable")))
        {
            nextSubDoc = new BsonDocument
            {
                { "State", "unknown" },
                { "Text", outcome.ShortText },
                { "FailureKind", (BsonValue?)outcome.FailureKind ?? BsonNull.Value },
                { "HttpStatus", (BsonValue?)outcome.HttpStatus ?? BsonNull.Value },
                { "At", now },
                { "ElapsedMs", (BsonValue?)outcome.ElapsedMs ?? BsonNull.Value },
                { "ConsecutiveFailures", prevFailures },
                { "Trigger", trigger },
            };
        }

        var gwCollection = targetType == "exchange" ? GwExchanges : GwPlatforms;
        var fb = Builders<BsonDocument>.Filter;
        var cipherFilter = testedCiphertext.Length > 0
            ? fb.Eq(encryptedField, testedCiphertext)
            : fb.Or(fb.Exists(encryptedField, false), fb.Eq(encryptedField, BsonNull.Value), fb.Eq(encryptedField, string.Empty));

        var updateDef = Builders<BsonDocument>.Update.Set("KeyVerificationLastAttemptAt", now);
        if (nextSubDoc is not null)
        {
            updateDef = updateDef.Set("KeyVerification", nextSubDoc);
        }

        var updateRes = await gwCollection.UpdateOneAsync(
            fb.And(
                fb.Eq("TenantId", tenantId),
                fb.Eq("_id", targetId),
                cipherFilter),
            updateDef,
            cancellationToken: CancellationToken.None);

        if (updateRes.MatchedCount == 0 && nextSubDoc is not null)
        {
            var existsInGw = await gwCollection.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetId)))
                .Limit(1)
                .AnyAsync(CancellationToken.None);
            if (!existsInGw)
            {
                var fbId = $"{tenantId}:{targetType}:{targetId}";
                await FallbackVerifications.ReplaceOneAsync(
                    Builders<BsonDocument>.Filter.Eq("_id", fbId),
                    new BsonDocument
                    {
                        { "_id", fbId },
                        { "TenantId", tenantId },
                        { "TargetType", targetType },
                        { "TargetId", targetId },
                        { "KeyVerification", nextSubDoc },
                        { "KeyVerificationLastAttemptAt", now },
                        { "UpdatedAt", now },
                    },
                    new ReplaceOptions { IsUpsert = true },
                    cancellationToken: CancellationToken.None);
            }
        }
    }

    private async Task PersistKeyVerificationStateAsync(
        string tenantId,
        string targetType,
        string targetId,
        string targetName,
        BsonDocument currentDoc,
        string state,
        string text,
        string? failureKind,
        int? httpStatus,
        long? elapsedMs,
        string trigger,
        string? keyFingerprint)
    {
        var encryptedField = targetType == "exchange" ? "TargetApiKeyEncrypted" : "ApiKeyEncrypted";
        var testedCiphertext = currentDoc.AsNullableString(encryptedField) ?? string.Empty;

        // 探测耗时期间若目标已被删除、停用或轮换/清除了密钥，跳过旧密钥结果的写回与告警副作用
        var latestDoc = targetType == "exchange"
            ? await FindVisibleExchangeAsync(tenantId, targetId, CancellationToken.None)
            : await FindVisiblePlatformAsync(tenantId, targetId, CancellationToken.None);
        if (latestDoc is null)
        {
            return;
        }
        var currentCiphertext = latestDoc.AsNullableString(encryptedField) ?? string.Empty;
        if (!string.Equals(currentCiphertext, testedCiphertext, StringComparison.Ordinal))
        {
            return;
        }

        var now = DateTime.UtcNow;
        var prevSub = ReadVerificationSubDoc(latestDoc);
        var prevFailures = prevSub?.AsNullableInt("ConsecutiveFailures") ?? 0;
        var consecutive = state is ("err" or "unreadable") ? prevFailures + 1 : 0;

        var subDoc = new BsonDocument
        {
            { "State", state },
            { "Text", text },
            { "FailureKind", (BsonValue?)failureKind ?? BsonNull.Value },
            { "HttpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
            { "At", now },
            { "ElapsedMs", (BsonValue?)elapsedMs ?? BsonNull.Value },
            { "ConsecutiveFailures", consecutive },
            { "Trigger", trigger },
        };

        var gwCollection = targetType == "exchange" ? GwExchanges : GwPlatforms;
        var fb = Builders<BsonDocument>.Filter;
        var cipherFilter = testedCiphertext.Length > 0
            ? fb.Eq(encryptedField, testedCiphertext)
            : fb.Or(fb.Exists(encryptedField, false), fb.Eq(encryptedField, BsonNull.Value), fb.Eq(encryptedField, string.Empty));
        var updateRes = await gwCollection.UpdateOneAsync(
            fb.And(
                fb.Eq("TenantId", tenantId),
                fb.Eq("_id", targetId),
                cipherFilter),
            Builders<BsonDocument>.Update
                .Set("KeyVerification", subDoc)
                .Set("KeyVerificationLastAttemptAt", now),
            cancellationToken: CancellationToken.None);

        // 若 GW 集合存在该文档但因并发轮换密文不匹配而未命中，立即中止后续兜底与告警副作用
        if (updateRes.MatchedCount == 0)
        {
            var existsInGw = await gwCollection.Find(fb.And(fb.Eq("TenantId", tenantId), fb.Eq("_id", targetId)))
                .Limit(1)
                .AnyAsync(CancellationToken.None);
            if (existsInGw)
            {
                return;
            }

            // 对尚未导入 GW 的内部租户 MAP 来源平台，写入网关库独立快照集合，绝不直写 MAP 业务库
            var fbId = $"{tenantId}:{targetType}:{targetId}";
            await FallbackVerifications.ReplaceOneAsync(
                Builders<BsonDocument>.Filter.Eq("_id", fbId),
                new BsonDocument
                {
                    { "_id", fbId },
                    { "TenantId", tenantId },
                    { "TargetType", targetType },
                    { "TargetId", targetId },
                    { "KeyVerification", subDoc },
                    { "KeyVerificationLastAttemptAt", now },
                    { "UpdatedAt", now },
                },
                new ReplaceOptions { IsUpsert = true },
                cancellationToken: CancellationToken.None);
        }

        if (consecutive >= KeyLoopConstants.DefaultNotifyAfterFailures)
        {
            await RecordConsecutiveFailureAlertAsync(
                tenantId, targetType, targetId, targetName,
                kind: "key-verification", consecutive, httpStatus, failureKind, text, keyFingerprint, now);
        }
        else if (state == "ok")
        {
            await ResolveOpenAlertsAsync(tenantId, targetType, targetId, now);
        }
    }

    private async Task RunScheduledModelProbesAsync(
        DateTime now,
        DateTime dueBefore,
        string correlationId,
        CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var filter = fb.And(
            fb.Eq("ProbeEnabled", true),
            fb.Ne("Enabled", false),
            fb.Or(
                fb.Exists("ProbeLastRunAt", false),
                fb.Eq("ProbeLastRunAt", BsonNull.Value),
                fb.Lt("ProbeLastRunAt", dueBefore)),
            fb.Or(
                fb.Exists("ProbeLeaseUntil", false),
                fb.Eq("ProbeLeaseUntil", BsonNull.Value),
                fb.Lt("ProbeLeaseUntil", now)));

        var dueModels = await GwModels.Find(filter).Limit(10).ToListAsync(ct);
        foreach (var snapshot in dueModels)
        {
            ct.ThrowIfCancellationRequested();
            var modelId = snapshot.GetStringOrEmpty("_id");
            var tenantId = snapshot.GetStringOrEmpty("TenantId");
            if (modelId.Length == 0 || tenantId.Length == 0) continue;

            var claimed = await GwModels.FindOneAndUpdateAsync(
                fb.And(filter, fb.Eq("_id", modelId), fb.Eq("TenantId", tenantId)),
                Builders<BsonDocument>.Update.Set("ProbeLeaseUntil", DateTime.UtcNow.AddMinutes(3)),
                new FindOneAndUpdateOptions<BsonDocument> { ReturnDocument = ReturnDocument.After },
                ct);

            if (claimed is null) continue;

            try
            {
                await ExecuteSingleScheduledModelProbeAsync(tenantId, claimed, correlationId, ct);
            }
            finally
            {
                await GwModels.UpdateOneAsync(
                    fb.And(fb.Eq("_id", modelId), fb.Eq("TenantId", tenantId)),
                    Builders<BsonDocument>.Update.Unset("ProbeLeaseUntil"),
                    cancellationToken: CancellationToken.None);
            }
        }
    }

    private async Task ExecuteSingleScheduledModelProbeAsync(
        string tenantId,
        BsonDocument modelDoc,
        string correlationId,
        CancellationToken ct)
    {
        var modelId = modelDoc.GetStringOrEmpty("_id");
        var modelName = modelDoc.GetStringOrEmpty("ModelName");
        var prevFailures = modelDoc.AsNullableInt("ProbeConsecutiveFailures") ?? 0;

        string state;
        int? httpStatus = null;
        long elapsedMs = 0;
        string? failureKind = null;
        string? reason = null;
        string? requestId = null;
        string? keyFp = null;

        var testedModelCiphertext = modelDoc.AsNullableString("ApiKeyEncrypted") ?? string.Empty;
        var testedPocketGroupId = modelDoc.AsNullableString("PocketGroupId") ?? string.Empty;
        var initialProbeEpoch = modelDoc.AsNullableString("ProbeCredentialEpoch") ?? string.Empty;
        var testedPlatformId = modelDoc.GetStringOrEmpty("PlatformId");
        var initialPlatformDoc = testedPlatformId.Length > 0 ? await FindVisiblePlatformAsync(tenantId, testedPlatformId, ct) : null;
        var testedPlatformCiphertext = initialPlatformDoc?.AsNullableString("ApiKeyEncrypted") ?? string.Empty;

        try
        {
            var (target, _) = await ResolveModelTestTargetAsync(tenantId, modelDoc, "direct", ct);
            keyFp = target.KeyFingerprint;
            var outcome = await _invoker.InvokeMinimalModelProbeAsync(
                target,
                correlationId: correlationId,
                requestPurpose: KeyLoopConstants.PurposeModelTest,
                writeRequestLog: true,
                timeoutSeconds: KeyLoopConstants.RotationItemTimeoutSeconds,
                ct: ct);

            state = outcome.Passed ? "ok" : "err";
            httpStatus = outcome.HttpStatus;
            elapsedMs = outcome.ElapsedMs;
            failureKind = outcome.FailureKind;
            reason = outcome.Reason;
            requestId = outcome.RequestId;
        }
        catch (KeyLoopException kex)
        {
            state = "err";
            failureKind = kex.Code;
            reason = kex.Message;
        }

        // 探测期间若型号已删除、关闭探测或生效密文（专属密钥或继承平台密钥）已变化，跳过过期状态与告警写回
        var latestModelDoc = await FindVisibleModelAsync(tenantId, modelId, CancellationToken.None);
        if (latestModelDoc is null
            || latestModelDoc.AsNullableBool("ProbeEnabled") != true
            || (latestModelDoc.AsNullableBool("Enabled") ?? true) == false)
        {
            return;
        }
        var currentModelCiphertext = latestModelDoc.AsNullableString("ApiKeyEncrypted") ?? string.Empty;
        var currentPocketGroupId = latestModelDoc.AsNullableString("PocketGroupId") ?? string.Empty;
        var currentProbeEpoch = latestModelDoc.AsNullableString("ProbeCredentialEpoch") ?? string.Empty;
        if (!string.Equals(currentModelCiphertext, testedModelCiphertext, StringComparison.Ordinal)
            || !string.Equals(currentPocketGroupId, testedPocketGroupId, StringComparison.Ordinal)
            || !string.Equals(currentProbeEpoch, initialProbeEpoch, StringComparison.Ordinal))
        {
            return;
        }
        if (currentModelCiphertext.Length == 0 && testedPlatformId.Length > 0)
        {
            var latestPlatformDoc = await FindVisiblePlatformAsync(tenantId, testedPlatformId, CancellationToken.None);
            var currentPlatformCiphertext = latestPlatformDoc?.AsNullableString("ApiKeyEncrypted") ?? string.Empty;
            if (!string.Equals(currentPlatformCiphertext, testedPlatformCiphertext, StringComparison.Ordinal))
            {
                return;
            }
        }

        var now = DateTime.UtcNow;
        var latestPrevFailures = latestModelDoc.AsNullableInt("ProbeConsecutiveFailures") ?? 0;
        var consecutive = state == "err" ? latestPrevFailures + 1 : 0;

        var mfb = Builders<BsonDocument>.Filter;
        var modelCipherFilter = testedModelCiphertext.Length > 0
            ? mfb.Eq("ApiKeyEncrypted", testedModelCiphertext)
            : mfb.Or(mfb.Exists("ApiKeyEncrypted", false), mfb.Eq("ApiKeyEncrypted", BsonNull.Value), mfb.Eq("ApiKeyEncrypted", string.Empty));
        var epochFilter = initialProbeEpoch.Length > 0
            ? mfb.Eq("ProbeCredentialEpoch", initialProbeEpoch)
            : mfb.Or(mfb.Exists("ProbeCredentialEpoch", false), mfb.Eq("ProbeCredentialEpoch", BsonNull.Value), mfb.Eq("ProbeCredentialEpoch", string.Empty));
        var modelUpdateRes = await GwModels.UpdateOneAsync(
            mfb.And(
                mfb.Eq("TenantId", tenantId),
                mfb.Eq("_id", modelId),
                mfb.Eq("ProbeEnabled", true),
                mfb.Ne("Enabled", false),
                modelCipherFilter,
                epochFilter),
            Builders<BsonDocument>.Update
                .Set("ProbeLastRunAt", now)
                .Set("ProbeLastState", state)
                .Set("ProbeConsecutiveFailures", consecutive),
            cancellationToken: CancellationToken.None);

        if (modelUpdateRes.MatchedCount == 0)
        {
            var existsInGwModels = await GwModels.Find(mfb.And(mfb.Eq("TenantId", tenantId), mfb.Eq("_id", modelId)))
                .Limit(1)
                .AnyAsync(CancellationToken.None);
            if (existsInGwModels)
            {
                return;
            }
        }

        // 若平台刚更新密文而尚未推进型号纪元，二次校验继承平台密文并在不一致时回滚本次旧探测计数且跳过历史与告警副作用
        if (testedModelCiphertext.Length == 0 && testedPlatformId.Length > 0)
        {
            var postPlatformDoc = await FindVisiblePlatformAsync(tenantId, testedPlatformId, CancellationToken.None);
            var postPlatformCiphertext = postPlatformDoc?.AsNullableString("ApiKeyEncrypted") ?? string.Empty;
            if (!string.Equals(postPlatformCiphertext, testedPlatformCiphertext, StringComparison.Ordinal))
            {
                await GwModels.UpdateOneAsync(
                    mfb.And(mfb.Eq("TenantId", tenantId), mfb.Eq("_id", modelId), epochFilter),
                    Builders<BsonDocument>.Update
                        .Set("ProbeConsecutiveFailures", 0)
                        .Unset("ProbeLastRunAt")
                        .Unset("ProbeLastState"),
                    cancellationToken: CancellationToken.None);
                return;
            }
        }

        await SaveModelTestHistoryAsync(
            tenantId, modelId, trigger: "probe", state: state,
            httpStatus: httpStatus, totalMs: elapsedMs, requestId: requestId, via: "direct", detail: state == "ok" ? null : reason);

        if (consecutive >= KeyLoopConstants.DefaultNotifyAfterFailures)
        {
            await RecordConsecutiveFailureAlertAsync(
                tenantId, "model", modelId, modelName,
                kind: "model-probe", consecutive, httpStatus, failureKind,
                reason ?? "定时健康探测失败", keyFp, now);
        }
        else if (state == "ok")
        {
            await ResolveOpenAlertsAsync(tenantId, "model", modelId, now);
        }
    }

    private async Task RecordConsecutiveFailureAlertAsync(
        string tenantId,
        string targetType,
        string targetId,
        string targetName,
        string kind,
        int consecutiveFailures,
        int? httpStatus,
        string? failureKind,
        string text,
        string? keyFingerprint,
        DateTime now)
    {
        var alertId = $"{tenantId}:{kind}:{targetType}:{targetId}";
        var existing = await Alerts.Find(Builders<BsonDocument>.Filter.Eq("_id", alertId)).FirstOrDefaultAsync();
        var wasOpen = existing?.GetStringOrEmpty("Status") == "open";

        var doc = new BsonDocument
        {
            { "_id", alertId },
            { "TenantId", tenantId },
            { "Kind", kind },
            { "TargetType", targetType },
            { "TargetId", targetId },
            { "TargetName", targetName },
            { "Status", "open" },
            { "ConsecutiveFailures", consecutiveFailures },
            { "HttpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
            { "FailureKind", (BsonValue?)failureKind ?? BsonNull.Value },
            { "Text", text },
            { "KeyFingerprint", string.IsNullOrEmpty(keyFingerprint) ? BsonNull.Value : keyFingerprint },
            { "NotifyRoles", new BsonArray { "owner", "admin" } },
            { "FirstFailedAt", wasOpen && existing!.AsNullableUtcDateTime("FirstFailedAt") is DateTime ff ? ff : now },
            { "UpdatedAt", now },
            { "ResolvedAt", BsonNull.Value },
        };

        await Alerts.ReplaceOneAsync(
            Builders<BsonDocument>.Filter.Eq("_id", alertId),
            doc,
            new ReplaceOptions { IsUpsert = true });

        var notifiedRecipients = await DeliverAlertNotificationsToOwnersAndAdminsAsync(
            tenantId,
            alertId,
            kind,
            targetType,
            targetId,
            targetName,
            consecutiveFailures,
            httpStatus,
            text,
            keyFingerprint,
            now);

        if (notifiedRecipients > 0)
        {
            await Alerts.UpdateOneAsync(
                Builders<BsonDocument>.Filter.Eq("_id", alertId),
                Builders<BsonDocument>.Update
                    .Set("NotifiedCount", notifiedRecipients)
                    .Set("LastNotifiedAt", now));
        }

        // 首次触发连续 2 次失败阈值时同步写入系统操作审计，确保管理员在审计中心可追溯
        if (!wasOpen)
        {
            var auditAction = kind == "model-probe" ? "model-probe.alert" : "key-verification.alert";
            var auditTargetType = targetType == "platform" ? "llmgw_platform" : targetType == "model" ? "llmgw_model" : "llmgw_model_exchange";
            await WriteAuditRecordAsync(
                tenantId, null, null, "system",
                action: auditAction,
                targetType: auditTargetType,
                targetId: targetId,
                targetName: targetName,
                success: false,
                reason: $"连续 {consecutiveFailures} 次验证失败：{text}",
                changes: new BsonDocument
                {
                    { "alertId", alertId },
                    { "consecutiveFailures", consecutiveFailures },
                    { "httpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
                    { "failureKind", (BsonValue?)failureKind ?? BsonNull.Value },
                    { "keyFingerprint", string.IsNullOrEmpty(keyFingerprint) ? BsonNull.Value : keyFingerprint },
                    { "notify", KeyLoopConstants.DefaultNotifyTarget },
                    { "notifiedRecipients", notifiedRecipients },
                },
                remoteIp: null,
                userAgent: "key-verification-scheduler");
        }
    }

    private async Task ResolveOpenAlertsAsync(string tenantId, string targetType, string targetId, DateTime now)
    {
        await Alerts.UpdateManyAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("TargetType", targetType),
                Builders<BsonDocument>.Filter.Eq("TargetId", targetId),
                Builders<BsonDocument>.Filter.Eq("Status", "open")),
            Builders<BsonDocument>.Update
                .Set("Status", "resolved")
                .Set("ResolvedAt", now)
                .Set("UpdatedAt", now));

        await ResolveDeliveredAlertNotificationsAsync(tenantId, targetType, targetId, now);
    }

    /// <summary>
    /// 与 PrdAgent DeploymentAuthority.IsAuthoritativeDeployment 保持同一权威口径：
    /// 共享 _mapDb 的 admin_notifications 被生产与各 CDS 分支预览共享，默认仅非分支预览（无 CDS_PROJECT_ID）
    /// 或显式开启 PlatformKeyIntegrity:ManageGlobalNotification=true 时写入/关闭站内通知，防止分支预览误污染全局通知中心。
    /// </summary>
    private bool CanDeliverSharedAdminNotifications()
    {
        var explicitFlag = _config["PlatformKeyIntegrity:ManageGlobalNotification"];
        if (bool.TryParse(explicitFlag, out var forced))
        {
            return forced;
        }
        return string.IsNullOrWhiteSpace(_config["CDS_PROJECT_ID"]);
    }

    private async Task<List<string>> ResolveTenantOwnerAndAdminMapUserIdsAsync(string tenantId)
    {
        var recipients = new HashSet<string>(StringComparer.Ordinal);
        var memberships = _gatewayDb.GetCollection<BsonDocument>("llmgw_memberships");
        var users = _gatewayDb.GetCollection<BsonDocument>("llmgw_console_users");
        var tenants = _gatewayDb.GetCollection<BsonDocument>("llmgw_tenants");

        var memberDocs = await memberships.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.Eq("Status", "active"),
                Builders<BsonDocument>.Filter.In("Role", new[] { LlmGwTenantRoles.Owner, LlmGwTenantRoles.Admin })))
            .ToListAsync();

        var consoleUserIds = memberDocs
            .Select(m => m.GetStringOrEmpty("UserId"))
            .Where(x => x.Length > 0)
            .ToHashSet(StringComparer.Ordinal);

        var tenantDoc = await tenants.Find(Builders<BsonDocument>.Filter.Eq("_id", tenantId)).FirstOrDefaultAsync();
        if (tenantDoc?.AsNullableString("OwnerUserId") is { Length: > 0 } ownerUid)
        {
            consoleUserIds.Add(ownerUid);
        }

        if (consoleUserIds.Count > 0)
        {
            var userDocs = await users.Find(Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.In("_id", consoleUserIds),
                    Builders<BsonDocument>.Filter.Ne("IsActive", false)))
                .ToListAsync();

            foreach (var u in userDocs)
            {
                var subject = u.AsNullableString("ExternalSubjectId")?.Trim();
                if (!string.IsNullOrWhiteSpace(subject) && subject.StartsWith("map:", StringComparison.OrdinalIgnoreCase))
                {
                    var mapUid = subject["map:".Length..].Trim();
                    if (mapUid.Length > 0) recipients.Add(mapUid);
                }
            }
        }

        // 内部租户兜底：同时覆盖尚未打开过网关 SSO 的活跃 MAP 系统管理员
        if (string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
        {
            var mapUsers = _mapDb.GetCollection<BsonDocument>("users");
            var adminFilter = Builders<BsonDocument>.Filter.Or(
                Builders<BsonDocument>.Filter.In("SystemRoleKey", new[] { "admin", "super_admin", "owner" }),
                Builders<BsonDocument>.Filter.Eq("Role", "ADMIN"),
                Builders<BsonDocument>.Filter.Eq("Role", 3));
            var mapAdmins = await mapUsers.Find(adminFilter)
                .Project(Builders<BsonDocument>.Projection.Include("_id").Include("UserId").Include("Status"))
                .Limit(50)
                .ToListAsync();

            foreach (var a in mapAdmins)
            {
                var st = a.AsNullableString("Status");
                if (string.Equals(st, "Disabled", StringComparison.OrdinalIgnoreCase) || string.Equals(st, "1", StringComparison.Ordinal))
                    continue;
                var uid = a.AsNullableString("UserId") ?? a.GetStringOrEmpty("_id");
                if (!string.IsNullOrWhiteSpace(uid)) recipients.Add(uid.Trim());
            }
        }

        return recipients.ToList();
    }

    private async Task<int> DeliverAlertNotificationsToOwnersAndAdminsAsync(
        string tenantId,
        string alertId,
        string kind,
        string targetType,
        string targetId,
        string targetName,
        long consecutiveFailures,
        int? httpStatus,
        string text,
        string? keyFingerprint,
        DateTime now)
    {
        if (!CanDeliverSharedAdminNotifications())
        {
            _logger.LogWarning(
                "[KeyLoop] 非权威部署观测到连续失败告警 {AlertId}（{TargetName}: {Reason}），仅写入网关告警表与日志，不写共享站内通知",
                alertId, targetName, text);
            return 0;
        }

        try
        {
            var recipientMapUserIds = await ResolveTenantOwnerAndAdminMapUserIdsAsync(tenantId);
            if (recipientMapUserIds.Count == 0)
            {
                return 0;
            }

            var notifications = _mapDb.GetCollection<BsonDocument>("admin_notifications");
            var title = kind == "model-probe"
                ? $"模型网关定时探测连续失败：{targetName}"
                : $"模型网关上游密钥验证连续失败：{targetName}";
            var statusPart = httpStatus.HasValue ? $"（HTTP {httpStatus.Value}）" : string.Empty;
            var fpPart = !string.IsNullOrWhiteSpace(keyFingerprint) ? $"，密钥 {keyFingerprint}" : string.Empty;
            var message = $"{targetName} 连续 {consecutiveFailures} 次健康探测未通过{statusPart}：{text}{fpPart}。请前往模型网关控制台核查线路或更换密钥。";
            var actionUrl = targetType == "model"
                ? $"/models?open={Uri.EscapeDataString(targetId)}&tab=test"
                : targetType == "exchange"
                    ? "/platforms?view=exchange&kind=exchange"
                    : $"/platforms?open=replace-{Uri.EscapeDataString(targetId)}";
            var actionLabel = targetType == "model" ? "去模型网关查看型号探测" : "去模型网关检查密钥";
            var alertTargetKey = $"{tenantId}:{targetType}:{targetId}";

            foreach (var mapUserId in recipientMapUserIds)
            {
                var noticeKey = $"llmgw-key-loop:{alertId}:{mapUserId}";
                var existing = await notifications.Find(Builders<BsonDocument>.Filter.Eq("Key", noticeKey)).FirstOrDefaultAsync();
                if (existing is not null)
                {
                    var wasHandled = !string.Equals(existing.AsNullableString("Status"), "open", StringComparison.OrdinalIgnoreCase);
                    var prevEpisode = existing.AsNullableLong("PushEpisode") ?? 0L;
                    var prevCount = existing.AsNullableLong("OccurrenceCount") ?? 1L;
                    var update = Builders<BsonDocument>.Update
                        .Set("Title", title)
                        .Set("Message", message)
                        .Set("Level", "error")
                        .Set("Status", "open")
                        .Set("IncidentState", "open")
                        .Set("AlertTargetKey", alertTargetKey)
                        .Set("LastOccurredAt", now)
                        .Set("OccurrenceCount", prevCount + 1)
                        .Set("ActionLabel", actionLabel)
                        .Set("ActionUrl", actionUrl)
                        .Set("ActionKind", "llm-gateway")
                        .Set("Section", "personal")
                        .Set("UpdatedAt", now)
                        .Set("ExpiresAt", now.AddDays(7));
                    if (wasHandled)
                    {
                        update = update
                            .Set("PushEpisode", prevEpisode + 1)
                            .Set("PushEpisodeStartedAtUtcTicks", now.Ticks)
                            .Set("HandledAt", BsonNull.Value)
                            .Set("RecoveredAt", BsonNull.Value);
                    }
                    await notifications.UpdateOneAsync(Builders<BsonDocument>.Filter.Eq("_id", existing["_id"]), update);
                }
                else
                {
                    var noticeDoc = new BsonDocument
                    {
                        { "_id", Guid.NewGuid().ToString("N") },
                        { "Key", noticeKey },
                        { "AlertTargetKey", alertTargetKey },
                        { "TargetUserId", mapUserId },
                        { "Title", title },
                        { "Message", message },
                        { "Level", "error" },
                        { "Status", "open" },
                        { "IncidentId", alertId },
                        { "IncidentState", "open" },
                        { "OccurrenceCount", consecutiveFailures },
                        { "FirstOccurredAt", now },
                        { "LastOccurredAt", now },
                        { "RecoveredAt", BsonNull.Value },
                        { "PushEpisode", 1L },
                        { "PushEpisodeStartedAtUtcTicks", now.Ticks },
                        { "ActionLabel", actionLabel },
                        { "ActionUrl", actionUrl },
                        { "ActionKind", "llm-gateway" },
                        { "Source", "llmgw-key-loop" },
                        { "Section", "personal" },
                        { "CreatedAt", now },
                        { "UpdatedAt", now },
                        { "HandledAt", BsonNull.Value },
                        { "ExpiresAt", now.AddDays(7) },
                    };
                    await notifications.InsertOneAsync(noticeDoc);
                }
            }

            return recipientMapUserIds.Count;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "[KeyLoop] 投递连续失败站内通知异常（alertId={AlertId}）", alertId);
            return 0;
        }
    }

    private async Task ResolveDeliveredAlertNotificationsAsync(string tenantId, string targetType, string targetId, DateTime now)
    {
        if (!CanDeliverSharedAdminNotifications())
        {
            return;
        }

        try
        {
            var notifications = _mapDb.GetCollection<BsonDocument>("admin_notifications");
            var alertTargetKey = $"{tenantId}:{targetType}:{targetId}";
            await notifications.UpdateManyAsync(
                Builders<BsonDocument>.Filter.And(
                    Builders<BsonDocument>.Filter.Eq("Source", "llmgw-key-loop"),
                    Builders<BsonDocument>.Filter.Eq("AlertTargetKey", alertTargetKey),
                    Builders<BsonDocument>.Filter.Eq("Status", "open")),
                Builders<BsonDocument>.Update
                    .Set("Status", "handled")
                    .Set("IncidentState", "recovered")
                    .Set("HandledAt", now)
                    .Set("RecoveredAt", now)
                    .Set("UpdatedAt", now));
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "[KeyLoop] 自动恢复站内通知状态异常（target={TargetType}:{TargetId}）", targetType, targetId);
        }
    }

    private async Task PurgeExpiredRetentionDocumentsAsync(DateTime now, CancellationToken ct)
    {
        try
        {
            var expiredRotation = Builders<BsonDocument>.Filter.Lte("ExpiresAt", now);
            await RotationTests.DeleteManyAsync(expiredRotation, ct);
            await ModelTests.DeleteManyAsync(expiredRotation, ct);
            await Evidence.DeleteManyAsync(expiredRotation, ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "[KeyLoop] 过期 30 天记录后台清理遇到非致命异常");
        }
    }

    // ────────────────────────── 第三方响应脱敏证据查询 ──────────────────────────

    public async Task<UpstreamEvidenceListDataDto> GetEvidenceAsync(
        HttpContext http,
        string? correlationId,
        string? requestId,
        int? limit,
        CancellationToken ct)
    {
        var access = TenantAccess.GetRequired(http);
        var now = DateTime.UtcNow;
        var fb = Builders<BsonDocument>.Filter;
        var filters = new List<FilterDefinition<BsonDocument>>
        {
            fb.Eq("TenantId", access.TenantId),
            fb.Gt("ExpiresAt", now),
        };

        var corr = correlationId?.Trim();
        var req = requestId?.Trim();
        if (!string.IsNullOrEmpty(corr) && !string.IsNullOrEmpty(req))
        {
            filters.Add(fb.And(fb.Eq("CorrelationId", corr), fb.Eq("RequestId", req)));
        }
        else if (!string.IsNullOrEmpty(corr))
        {
            filters.Add(fb.Or(fb.Eq("CorrelationId", corr), fb.Eq("RequestId", corr)));
        }
        else if (!string.IsNullOrEmpty(req))
        {
            filters.Add(fb.Eq("RequestId", req));
        }

        var take = Math.Clamp(limit ?? 20, 1, 100);
        var docs = await Evidence.Find(fb.And(filters))
            .Sort(Builders<BsonDocument>.Sort.Descending("StartedAt"))
            .Limit(take)
            .ToListAsync(ct);

        var items = docs.Select(d =>
        {
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (d.TryGetValue("SafeHeaders", out var sh) && sh.IsBsonDocument)
            {
                foreach (var el in sh.AsBsonDocument.Elements)
                    headers[el.Name] = el.Value.IsBsonNull ? string.Empty : el.Value.ToString() ?? string.Empty;
            }

            var fields = new Dictionary<string, string>(StringComparer.Ordinal);
            if (d.TryGetValue("FieldStates", out var fs) && fs.IsBsonDocument)
            {
                foreach (var el in fs.AsBsonDocument.Elements)
                    fields[el.Name] = el.Value.IsBsonNull ? string.Empty : el.Value.ToString() ?? string.Empty;
            }

            return new UpstreamEvidenceItemDto
            {
                Id = d.GetStringOrEmpty("_id"),
                CorrelationId = d.GetStringOrEmpty("CorrelationId"),
                RequestId = d.GetStringOrEmpty("RequestId"),
                TargetType = d.GetStringOrEmpty("TargetType"),
                TargetId = d.GetStringOrEmpty("TargetId"),
                Service = d.GetStringOrEmpty("Service"),
                Operation = d.GetStringOrEmpty("Operation"),
                Attempt = d.AsNullableInt("Attempt") ?? 1,
                Method = d.GetStringOrEmpty("Method"),
                RedactedUrl = d.GetStringOrEmpty("RedactedUrl"),
                KeyFingerprint = d.AsNullableString("KeyFingerprint"),
                StartedAt = d.AsNullableUtcDateTime("StartedAt").ToIso() ?? string.Empty,
                EndedAt = d.AsNullableUtcDateTime("EndedAt").ToIso() ?? string.Empty,
                ElapsedMs = d.AsNullableLong("ElapsedMs") ?? 0,
                ReceivedResponse = d.AsNullableBool("ReceivedResponse") ?? false,
                FailureStage = d.AsNullableString("FailureStage"),
                HttpStatus = d.AsNullableInt("HttpStatus"),
                ContentType = d.AsNullableString("ContentType"),
                UpstreamRequestId = d.AsNullableString("UpstreamRequestId"),
                UpstreamErrorCode = d.AsNullableString("UpstreamErrorCode"),
                UpstreamErrorType = d.AsNullableString("UpstreamErrorType"),
                RedactedUpstreamReason = d.AsNullableString("RedactedUpstreamReason"),
                SafeHeaders = headers,
                BodySnapshot = d.AsNullableString("BodySnapshot"),
                OriginalBytes = d.AsNullableInt("OriginalBytes") ?? 0,
                Truncated = d.AsNullableBool("Truncated") ?? false,
                TruncateReason = d.AsNullableString("TruncateReason"),
                ParseSucceeded = d.AsNullableBool("ParseSucceeded") ?? false,
                FieldStates = fields,
                FailureKind = d.AsNullableString("FailureKind"),
                LocalConclusion = d.GetStringOrEmpty("LocalConclusion"),
                RecoveryNextStep = d.AsNullableString("RecoveryNextStep"),
            };
        }).ToList();

        return new UpstreamEvidenceListDataDto { Items = items };
    }

    // ────────────────────────── 内部共用辅助方法 ──────────────────────────

    private static FilterDefinition<BsonDocument> BuildCleanBusinessLogFilter()
    {
        var fb = Builders<BsonDocument>.Filter;
        var legacyOp = fb.Or(fb.Exists("Operation", false), fb.Eq("Operation", BsonNull.Value));
        var legacyBiz = fb.And(
            legacyOp,
            fb.Ne("IsHealthProbe", true),
            fb.Or(fb.Ne("RequestType", "video-gen"), fb.Nin("HttpMethod", new[] { "GET", "DELETE" })));

        return fb.And(
            fb.Not(LogTraceQuery.LegacySummary),
            fb.Ne("IsHealthProbe", true),
            fb.Nin("RequestPurpose", KeyLoopPolicy.ExcludedRequestPurposes),
            fb.Or(fb.In("Operation", new[] { "invoke", "submit" }), legacyBiz));
    }

    private async Task<List<BsonDocument>> LoadVisiblePlatformsAsync(string tenantId, CancellationToken ct)
    {
        var gwDocs = await GwPlatforms.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Ascending("Name"))
            .ToListAsync(ct);
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
            return gwDocs;

        var mapDocs = await MapPlatforms.Find(FilterDefinition<BsonDocument>.Empty)
            .Sort(Builders<BsonDocument>.Sort.Ascending("Name"))
            .ToListAsync(ct);
        var gwIds = gwDocs.Select(d => d.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToHashSet(StringComparer.Ordinal);
        return gwDocs.Concat(mapDocs.Where(d => !gwIds.Contains(d.GetStringOrEmpty("_id")))).ToList();
    }

    private async Task<List<BsonDocument>> LoadVisibleModelsAsync(string tenantId, CancellationToken ct)
    {
        var gwDocs = await GwModels.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Ascending("Priority"))
            .ToListAsync(ct);
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
            return gwDocs;

        var mapDocs = await MapModels.Find(FilterDefinition<BsonDocument>.Empty)
            .Sort(Builders<BsonDocument>.Sort.Ascending("Priority"))
            .ToListAsync(ct);
        var gwIds = gwDocs.Select(d => d.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToHashSet(StringComparer.Ordinal);
        return gwDocs.Concat(mapDocs.Where(d => !gwIds.Contains(d.GetStringOrEmpty("_id")))).ToList();
    }

    private async Task<List<BsonDocument>> LoadVisibleExchangesAsync(string tenantId, CancellationToken ct)
    {
        var gwDocs = await GwExchanges.Find(Builders<BsonDocument>.Filter.Eq("TenantId", tenantId))
            .Sort(Builders<BsonDocument>.Sort.Ascending("Name"))
            .ToListAsync(ct);
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal))
            return gwDocs;

        var mapDocs = await MapExchanges.Find(FilterDefinition<BsonDocument>.Empty)
            .Sort(Builders<BsonDocument>.Sort.Ascending("Name"))
            .ToListAsync(ct);
        var gwIds = gwDocs.Select(d => d.GetStringOrEmpty("_id")).Where(x => x.Length > 0).ToHashSet(StringComparer.Ordinal);
        return gwDocs.Concat(mapDocs.Where(d => !gwIds.Contains(d.GetStringOrEmpty("_id")))).ToList();
    }

    private async Task<BsonDocument?> FindVisiblePlatformAsync(string tenantId, string id, CancellationToken ct)
    {
        var gw = await GwPlatforms.Find(Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id))).FirstOrDefaultAsync(ct);
        if (gw is not null) return gw;
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal)) return null;
        return await MapPlatforms.Find(Builders<BsonDocument>.Filter.Eq("_id", id)).FirstOrDefaultAsync(ct);
    }

    private async Task<BsonDocument?> FindVisibleModelAsync(string tenantId, string id, CancellationToken ct)
    {
        var gw = await GwModels.Find(Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id))).FirstOrDefaultAsync(ct);
        if (gw is not null) return gw;
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal)) return null;
        return await MapModels.Find(Builders<BsonDocument>.Filter.Eq("_id", id)).FirstOrDefaultAsync(ct);
    }

    private async Task<BsonDocument?> FindVisibleExchangeAsync(string tenantId, string id, CancellationToken ct)
    {
        var gw = await GwExchanges.Find(Builders<BsonDocument>.Filter.And(
            Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
            Builders<BsonDocument>.Filter.Eq("_id", id))).FirstOrDefaultAsync(ct);
        if (gw is not null) return gw;
        if (!string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal)) return null;
        return await MapExchanges.Find(Builders<BsonDocument>.Filter.Eq("_id", id)).FirstOrDefaultAsync(ct);
    }

    private async Task<(
        BsonDocument TargetDoc,
        BsonDocument? PlatformDoc,
        string TargetName,
        string BaseUrl,
        string ProtocolOrType,
        string? StoredEncryptedKey,
        string? AuthScheme,
        string? TransformerType)>
        ResolveTargetContextAsync(string tenantId, string targetType, string targetId, CancellationToken ct)
    {
        if (targetType == "platform")
        {
            var doc = await FindVisiblePlatformAsync(tenantId, targetId, ct)
                ?? throw new KeyLoopException("NOT_FOUND", "供应方不存在或无权访问", 404);
            return (
                doc,
                doc,
                doc.AsNullableString("Name") ?? targetId,
                doc.AsNullableString("ApiUrl") ?? string.Empty,
                doc.AsNullableString("PlatformType") ?? "openai",
                doc.AsNullableString("ApiKeyEncrypted"),
                null,
                null);
        }

        if (targetType == "model")
        {
            var doc = await FindVisibleModelAsync(tenantId, targetId, ct)
                ?? throw new KeyLoopException("NOT_FOUND", "上游型号不存在或无权访问", 404);
            var pid = doc.GetStringOrEmpty("PlatformId");
            var pDoc = pid.Length > 0 ? await FindVisiblePlatformAsync(tenantId, pid, ct) : null;
            var ownEnc = doc.AsNullableString("ApiKeyEncrypted");
            var effectiveEnc = !string.IsNullOrWhiteSpace(ownEnc) ? ownEnc : pDoc?.AsNullableString("ApiKeyEncrypted");
            return (
                doc,
                pDoc,
                doc.AsNullableString("Name") ?? doc.GetStringOrEmpty("ModelName"),
                doc.AsNullableString("ApiUrl") ?? pDoc?.AsNullableString("ApiUrl") ?? string.Empty,
                doc.AsNullableString("Protocol") ?? pDoc?.AsNullableString("PlatformType") ?? "openai",
                effectiveEnc,
                null,
                null);
        }

        if (targetType == "exchange")
        {
            var doc = await FindVisibleExchangeAsync(tenantId, targetId, ct)
                ?? throw new KeyLoopException("NOT_FOUND", "转接上游不存在或无权访问", 404);
            return (
                doc,
                null,
                doc.AsNullableString("Name") ?? targetId,
                doc.GetStringOrEmpty("TargetUrl"),
                doc.AsNullableString("TransformerType") ?? "passthrough",
                doc.AsNullableString("TargetApiKeyEncrypted"),
                doc.AsNullableString("TargetAuthScheme"),
                doc.AsNullableString("TransformerType"));
        }

        throw new KeyLoopException("INVALID_INPUT", "不支持的 targetType", 400);
    }

    private async Task<List<AffectedModelCandidate>> LoadAffectedModelCandidatesAsync(
        string tenantId,
        string targetType,
        string targetId,
        BsonDocument targetDoc,
        CancellationToken ct)
    {
        var from7d = DateTime.UtcNow.AddDays(-7);

        if (targetType == "platform")
        {
            var allModels = await LoadVisibleModelsAsync(tenantId, ct);
            // 仅统计继承该供应方密钥（无自身 ApiKeyEncrypted）且处于启用状态的型号
            var affectedDocs = allModels
                .Where(m => m.GetStringOrEmpty("PlatformId") == targetId
                    && (m.AsNullableBool("Enabled") ?? true)
                    && string.IsNullOrWhiteSpace(m.AsNullableString("ApiKeyEncrypted")))
                .ToList();

            if (affectedDocs.Count == 0) return [];

            var callsByModelName = await Query7dCallsByModelNameAsync(tenantId, targetId, from7d, ct);
            return affectedDocs.Select(m =>
            {
                var mName = m.GetStringOrEmpty("ModelName");
                var calls = callsByModelName.GetValueOrDefault(mName, 0L);
                return ToCandidate(m, calls);
            }).ToList();
        }

        if (targetType == "model")
        {
            if ((targetDoc.AsNullableBool("Enabled") ?? true) == false)
                return [];

            var pid = targetDoc.GetStringOrEmpty("PlatformId");
            var mName = targetDoc.GetStringOrEmpty("ModelName");
            var callsByModelName = await Query7dCallsByModelNameAsync(tenantId, pid, from7d, ct);
            return [ToCandidate(targetDoc, callsByModelName.GetValueOrDefault(mName, 0L))];
        }

        if (targetType == "exchange")
        {
            var list = new List<AffectedModelCandidate>();
            if (targetDoc.TryGetValue("Models", out var mv) && mv.IsBsonArray && mv.AsBsonArray.Count > 0)
            {
                var idx = 0;
                foreach (var item in mv.AsBsonArray.OfType<BsonDocument>())
                {
                    if ((item.AsNullableBool("Enabled") ?? true) == false) continue;
                    var mid = item.GetStringOrEmpty("ModelId");
                    if (mid.Length == 0) continue;
                    list.Add(new AffectedModelCandidate(
                        ModelId: mid,
                        ModelName: mid,
                        DisplayName: item.AsNullableString("DisplayName"),
                        Priority: idx++,
                        Calls7d: 0,
                        InputPricePerMillion: null,
                        OutputPricePerMillion: null,
                        PricePerCall: null,
                        PriceCurrency: null));
                }
            }
            else
            {
                var aliases = targetDoc.AsStringList("ModelAliases");
                var single = targetDoc.AsNullableString("ModelAlias");
                if (!string.IsNullOrWhiteSpace(single) && !aliases.Contains(single, StringComparer.OrdinalIgnoreCase))
                    aliases.Insert(0, single);
                var idx = 0;
                foreach (var alias in aliases)
                {
                    list.Add(new AffectedModelCandidate(alias, alias, null, idx++, 0, null, null, null, null));
                }
            }
            return list;
        }

        return [];
    }

    private async Task<Dictionary<string, long>> Query7dCallsByModelNameAsync(
        string tenantId,
        string? platformId,
        DateTime from7d,
        CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var filters = new List<FilterDefinition<BsonDocument>>
        {
            fb.Eq("TenantId", tenantId),
            fb.Gte("StartedAt", from7d),
            BuildCleanBusinessLogFilter(),
        };
        if (!string.IsNullOrWhiteSpace(platformId))
            filters.Add(fb.Eq("PlatformId", platformId));

        var rows = await Logs.Aggregate()
            .Match(fb.And(filters))
            .Group(new BsonDocument
            {
                { "_id", "$Model" },
                { "calls", new BsonDocument("$sum", 1) },
            })
            .ToListAsync(ct);

        var dict = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        foreach (var r in rows)
        {
            var m = r.AsNullableString("_id")?.Trim();
            if (!string.IsNullOrEmpty(m))
                dict[m] = dict.GetValueOrDefault(m) + (r.AsNullableLong("calls") ?? 0);
        }
        return dict;
    }

    private static AffectedModelCandidate ToCandidate(BsonDocument m, long calls7d)
    {
        var modelName = m.GetStringOrEmpty("ModelName");
        var caps = KeyLoopPolicy.ReadEnabledCapabilities(m);
        var inferred = ProviderPresets.InferCapabilities(modelName);
        var isImageGen = m.AsNullableBool("IsImageGen") == true
            || caps.Contains("image_generation") || caps.Contains("generation")
            || (caps.Count == 0 && inferred.Contains("image_generation"));
        var isEmbedding = caps.Contains("embedding") || (caps.Count == 0 && inferred.Contains("embedding"));

        var displayName = m.AsNullableString("Name")?.Trim();
        if (string.Equals(displayName, modelName, StringComparison.Ordinal))
            displayName = null;

        return new AffectedModelCandidate(
            ModelId: m.GetStringOrEmpty("_id"),
            ModelName: modelName,
            DisplayName: string.IsNullOrEmpty(displayName) ? null : displayName,
            Priority: m.AsNullableInt("Priority") ?? 100,
            Calls7d: calls7d,
            InputPricePerMillion: m.AsNullableDecimal("InputPricePerMillion"),
            OutputPricePerMillion: m.AsNullableDecimal("OutputPricePerMillion"),
            PricePerCall: m.AsNullableDecimal("PricePerCall"),
            PriceCurrency: m.AsNullableString("PriceCurrency"),
            IsImageGen: isImageGen,
            IsEmbedding: isEmbedding);
    }

    private async Task<Dictionary<string, string>> LoadRotationTestSummariesAsync(
        string tenantId,
        IEnumerable<BsonDocument> audits,
        CancellationToken ct)
    {
        var rtIds = audits
            .Select(a => a.TryGetValue("Changes", out var c) && c.IsBsonDocument ? c.AsBsonDocument.AsNullableString("rotationTestId") : null)
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Select(x => x!)
            .Distinct(StringComparer.Ordinal)
            .ToList();

        if (rtIds.Count == 0) return new Dictionary<string, string>(StringComparer.Ordinal);

        var docs = await RotationTests.Find(Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("TenantId", tenantId),
                Builders<BsonDocument>.Filter.In("_id", rtIds)))
            .Project(Builders<BsonDocument>.Projection.Include("Status").Include("Total").Include("Done").Include("Passed"))
            .ToListAsync(ct);

        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var d in docs)
        {
            var id = d.GetStringOrEmpty("_id");
            var status = d.GetStringOrEmpty("Status");
            var total = d.AsNullableInt("Total") ?? 0;
            var done = d.AsNullableInt("Done") ?? 0;
            var passed = d.AsNullableInt("Passed") ?? 0;
            if (total == 0) continue;
            map[id] = status is ("queued" or "running")
                ? $"正在测试（{done} / {total}）"
                : $"测试 {total} 个型号，{passed} 个通过";
        }
        return map;
    }

    private static List<KeyHistoryEntryDto> BuildKeyHistory(
        IReadOnlyList<BsonDocument> audits,
        string prefix,
        bool revealFp,
        IReadOnlyDictionary<string, string> testSummaries)
    {
        var result = new List<KeyHistoryEntryDto>();
        foreach (var a in audits)
        {
            if (result.Count >= 10) break;
            var rawAction = a.GetStringOrEmpty("Action");
            var changes = a.TryGetValue("Changes", out var cv) && cv.IsBsonDocument ? cv.AsBsonDocument : new BsonDocument();

            if (rawAction == $"{prefix}.create")
            {
                var createdHasKey = changes.AsNullableBool("hasKey") == true
                    || (changes.TryGetValue("hasKey", out var hk) && hk.IsBsonDocument && hk.AsBsonDocument.AsNullableBool("to") == true);
                if (!createdHasKey) continue;
            }

            string action;
            if (rawAction == $"{prefix}.delete_api_key")
            {
                action = "delete";
            }
            else if (rawAction == $"{prefix}.create")
            {
                action = "set";
            }
            else
            {
                var hadBefore = changes.TryGetValue("hasKey", out var hk) && hk.IsBsonDocument
                    ? hk.AsBsonDocument.AsNullableBool("from")
                    : null;
                action = hadBefore == false ? "set" : "rotate";
            }

            var (fromFp, toFp) = KeyLoopPolicy.ReadFingerprintTransition(changes);
            var rtId = changes.AsNullableString("rotationTestId");
            testSummaries.TryGetValue(rtId ?? string.Empty, out var summary);

            result.Add(new KeyHistoryEntryDto
            {
                Action = action,
                Fingerprint = KeyLoopPolicy.MaskFingerprint(toFp, revealFp),
                PreviousFingerprint = KeyLoopPolicy.MaskFingerprint(fromFp, revealFp),
                At = a.AsNullableUtcDateTime("CreatedAt").ToIso() ?? string.Empty,
                Actor = a.AsNullableString("ActorUsername"),
                RotationTestId = rtId,
                TestSummary = summary,
            });
        }
        return result;
    }

    private static BsonDocument? ReadVerificationSubDoc(BsonDocument doc)
    {
        if (doc.TryGetValue("KeyVerification", out var kv) && kv.IsBsonDocument)
            return kv.AsBsonDocument;
        return null;
    }

    private static KeyVerificationDto MapKeyVerification(string keyStatus, BsonDocument? sub)
    {
        if (keyStatus == "missing")
        {
            return new KeyVerificationDto
            {
                State = "missing",
                Text = "未配置密钥",
            };
        }
        if (keyStatus == "unreadable")
        {
            return new KeyVerificationDto
            {
                State = "unreadable",
                Text = "密钥无法解密",
                FailureKind = "KEY_UNREADABLE",
                At = sub?.AsNullableUtcDateTime("At").ToIso(),
                ConsecutiveFailures = sub?.AsNullableInt("ConsecutiveFailures") ?? 0,
                Trigger = sub?.AsNullableString("Trigger"),
            };
        }

        if (sub is null)
        {
            return new KeyVerificationDto
            {
                State = "unknown",
                Text = "尚未验证",
            };
        }

        var state = sub.AsNullableString("State") ?? "unknown";
        if (state is not ("ok" or "err" or "unreadable" or "missing" or "unknown"))
            state = "unknown";

        return new KeyVerificationDto
        {
            State = state,
            Text = sub.AsNullableString("Text") ?? (state == "ok" ? "验证通过" : "尚未验证"),
            FailureKind = sub.AsNullableString("FailureKind"),
            HttpStatus = sub.AsNullableInt("HttpStatus"),
            At = sub.AsNullableUtcDateTime("At").ToIso(),
            ElapsedMs = sub.AsNullableLong("ElapsedMs"),
            ConsecutiveFailures = sub.AsNullableInt("ConsecutiveFailures") ?? 0,
            Trigger = sub.AsNullableString("Trigger"),
        };
    }

    private static RotationTestDto MapRotationTest(BsonDocument d, bool revealFp)
    {
        var itemsArr = d.TryGetValue("Items", out var iv) && iv.IsBsonArray ? iv.AsBsonArray : new BsonArray();
        var items = itemsArr.OfType<BsonDocument>().Select(i => new RotationTestItemDto
        {
            ModelId = i.GetStringOrEmpty("ModelId"),
            ModelName = i.GetStringOrEmpty("ModelName"),
            DisplayName = i.AsNullableString("DisplayName"),
            State = i.AsNullableString("State") ?? "pending",
            HttpStatus = i.AsNullableInt("HttpStatus"),
            ElapsedMs = i.AsNullableLong("ElapsedMs"),
            CostUsd = i.AsNullableDecimal("CostUsd"),
            FailureKind = i.AsNullableString("FailureKind"),
            Reason = i.AsNullableString("Reason"),
            Next = i.AsNullableString("Next"),
            RequestId = i.AsNullableString("RequestId"),
        }).ToList();

        var startedAt = d.AsNullableUtcDateTime("StartedAt");
        var status = d.AsNullableString("Status") ?? "queued";
        var storedElapsed = d.AsNullableLong("ElapsedMs") ?? 0;
        if (status is ("queued" or "running") && startedAt.HasValue)
        {
            storedElapsed = Math.Max(storedElapsed, (long)(DateTime.UtcNow - startedAt.Value).TotalMilliseconds);
        }

        return new RotationTestDto
        {
            Id = d.GetStringOrEmpty("_id"),
            TargetType = d.AsNullableString("TargetType") ?? "platform",
            TargetId = d.GetStringOrEmpty("TargetId"),
            TargetName = d.GetStringOrEmpty("TargetName"),
            Scope = d.AsNullableString("Scope") ?? "top",
            Trigger = d.AsNullableString("Trigger") ?? "rotation",
            Status = status,
            Total = d.AsNullableInt("Total") ?? items.Count,
            Done = d.AsNullableInt("Done") ?? 0,
            Passed = d.AsNullableInt("Passed") ?? 0,
            Failed = d.AsNullableInt("Failed") ?? 0,
            ElapsedMs = storedElapsed,
            CostUsd = items.Count > 0
                ? KeyLoopPolicy.AggregateRotationTotalCostUsd(items.Select(i => (i.State, i.CostUsd)))
                : d.AsNullableDecimal("CostUsd"),
            Coverage = d.GetStringOrEmpty("Coverage"),
            OldFingerprint = KeyLoopPolicy.MaskFingerprint(d.AsNullableString("OldFingerprint"), revealFp),
            NewFingerprint = KeyLoopPolicy.MaskFingerprint(d.AsNullableString("NewFingerprint"), revealFp),
            Actor = d.AsNullableString("Actor"),
            StartedAt = startedAt.ToIso() ?? string.Empty,
            FinishedAt = d.AsNullableUtcDateTime("FinishedAt").ToIso(),
            Items = items,
        };
    }

    private static ProbeSettingsDto BuildProbeSettings(BsonDocument modelDoc)
    {
        var interval = modelDoc.AsNullableInt("ProbeIntervalMinutes") ?? KeyLoopConstants.DefaultVerifyIntervalMinutes;
        var estMonthly = KeyLoopPolicy.EstimateMonthlyProbeCostUsd(
            modelDoc.AsNullableDecimal("InputPricePerMillion"),
            modelDoc.AsNullableDecimal("OutputPricePerMillion"),
            modelDoc.AsNullableDecimal("PricePerCall"),
            modelDoc.AsNullableString("PriceCurrency"),
            interval);

        var lastState = modelDoc.AsNullableString("ProbeLastState");
        if (lastState is not ("ok" or "err")) lastState = null;

        return new ProbeSettingsDto
        {
            Enabled = modelDoc.AsNullableBool("ProbeEnabled") == true,
            IntervalMinutes = interval,
            NotifyAfterFailures = KeyLoopConstants.DefaultNotifyAfterFailures,
            Notify = KeyLoopConstants.DefaultNotifyTarget,
            EstMonthlyCostUsd = estMonthly,
            LastRunAt = modelDoc.AsNullableUtcDateTime("ProbeLastRunAt").ToIso(),
            LastState = lastState,
        };
    }

    private async Task SaveModelTestHistoryAsync(
        string tenantId,
        string modelId,
        string trigger,
        string state,
        int? httpStatus,
        long? totalMs,
        string? requestId,
        string? via,
        string? detail,
        string? explicitId = null)
    {
        try
        {
            var now = DateTime.UtcNow;
            var doc = new BsonDocument
            {
                { "_id", explicitId ?? ("mth-" + Guid.NewGuid().ToString("N")[..20]) },
                { "TenantId", tenantId },
                { "ModelId", modelId },
                { "Trigger", trigger },
                { "State", state },
                { "HttpStatus", (BsonValue?)httpStatus ?? BsonNull.Value },
                { "TotalMs", (BsonValue?)totalMs ?? BsonNull.Value },
                { "RequestId", (BsonValue?)requestId ?? BsonNull.Value },
                { "Via", (BsonValue?)via ?? BsonNull.Value },
                { "Detail", string.IsNullOrWhiteSpace(detail) ? BsonNull.Value : detail },
                { "CreatedAt", now },
                { "ExpiresAt", now.AddDays(KeyLoopConstants.RetentionDays) },
            };
            await ModelTests.InsertOneAsync(doc, cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[KeyLoop] 写入型号测试历史失败 modelId={ModelId}", modelId);
        }
    }

    private async Task WriteAuditRecordAsync(
        string tenantId,
        string? teamId,
        string? actorUserId,
        string actorUsername,
        string action,
        string targetType,
        string? targetId,
        string? targetName,
        bool success,
        string? reason,
        BsonDocument changes,
        string? remoteIp,
        string? userAgent)
    {
        try
        {
            var doc = new BsonDocument
            {
                { "_id", Guid.NewGuid().ToString("N") },
                { "TenantId", tenantId },
                { "TeamId", string.IsNullOrWhiteSpace(teamId) ? BsonNull.Value : teamId },
                { "Action", action },
                { "TargetType", targetType },
                { "TargetId", string.IsNullOrWhiteSpace(targetId) ? BsonNull.Value : targetId },
                { "TargetName", string.IsNullOrWhiteSpace(targetName) ? BsonNull.Value : targetName },
                { "ActorUserId", string.IsNullOrWhiteSpace(actorUserId) ? BsonNull.Value : actorUserId },
                { "ActorUsername", actorUsername },
                { "Success", success },
                { "Reason", string.IsNullOrWhiteSpace(reason) ? BsonNull.Value : reason },
                { "Changes", changes },
                { "RemoteIp", string.IsNullOrWhiteSpace(remoteIp) ? BsonNull.Value : remoteIp },
                { "UserAgent", string.IsNullOrWhiteSpace(userAgent) ? BsonNull.Value : userAgent },
                { "CreatedAt", DateTime.UtcNow },
            };
            await Audits.InsertOneAsync(doc, cancellationToken: CancellationToken.None);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "[KeyLoop] 写入操作审计失败 action={Action}", action);
        }
    }

    private static IEnumerable<BsonDocument> ReadFacetArray(BsonDocument facetDoc, string key)
    {
        if (facetDoc.TryGetValue(key, out var val) && val.IsBsonArray)
            return val.AsBsonArray.OfType<BsonDocument>();
        return [];
    }

    private static string? TryExtractHost(string? rawUrl)
    {
        if (string.IsNullOrWhiteSpace(rawUrl)) return null;
        var probe = rawUrl.Replace("{model}", "probe", StringComparison.Ordinal);
        return Uri.TryCreate(probe, UriKind.Absolute, out var uri) ? uri.IdnHost : null;
    }
}
