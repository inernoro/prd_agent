using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.LogicalModels;
using PrdAgent.LlmGw.Models;
using PrdAgent.LlmGw.Mongo;
using PrdAgent.LlmGw.Provisioning;
using PrdAgent.LlmGw.Security;

namespace PrdAgent.LlmGw.ModelAdvisories;

// ── DTO ─────────────────────────────────────────────────────────────────

public sealed class PinnedSyncCandidateDto
{
    public string Key { get; set; } = string.Empty;
    public string PlatformId { get; set; } = string.Empty;
    public string PlatformName { get; set; } = string.Empty;
    public string ModelId { get; set; } = string.Empty;
    public string? PhysicalModelDocId { get; set; }
    public string SuggestedPublicId { get; set; } = string.Empty;
    public string DisplayName { get; set; } = string.Empty;
    public string ModelType { get; set; } = "chat";
    public List<string> Capabilities { get; set; } = new();
    public bool IsFlagship { get; set; }
    public int RecommendedRank { get; set; } = 100;
    public string Reason { get; set; } = string.Empty;
    public bool HasPricing { get; set; }
    public decimal? InputPricePerMillion { get; set; }
    public decimal? OutputPricePerMillion { get; set; }
    public long? PublishedAtEpoch { get; set; }
    public string Source { get; set; } = "discovered";
}

public sealed class PinnedSyncPreviewDto
{
    public bool AutoSyncEnabled { get; set; }
    public int IntervalHours { get; set; }
    public string? LastScanAt { get; set; }
    public string? LastSuccessAt { get; set; }
    public string? LastApplyAt { get; set; }
    public int TotalCandidates { get; set; }
    public int FlagshipCount { get; set; }
    public int ScannedPlatforms { get; set; }
    public List<string> Warnings { get; set; } = new();
    public List<PinnedSyncCandidateDto> Candidates { get; set; } = new();
}

public sealed class PinnedSyncApplyRequestDto
{
    public List<string>? Keys { get; set; }
    public bool SyncAll { get; set; }
    public bool SyncAllFlagship { get; set; }
}

public sealed class PinnedSyncApplyResultDto
{
    public int CreatedLogicalModels { get; set; }
    public int CreatedPhysicalModels { get; set; }
    public int CreatedOfferings { get; set; }
    public int SkippedExisting { get; set; }
    public List<string> SyncedPublicIds { get; set; } = new();
    public List<string> Errors { get; set; } = new();
    public string Message { get; set; } = string.Empty;
}

// ── 最新主流旗舰模型识别规则（纯函数，供单测直接验证）──────────────────────

public static partial class PinnedModelCatalogRules
{
    [GeneratedRegex(@"^(?:openai/|anthropic/|google/|deepseek/|bytedance/|qwen/|x-ai/|moonshotai/|z-ai/)?(?:gpt-(?:5|6)(?:[.\-_a-z0-9]*)?|gpt-image-\d+(?:[.\-_a-z0-9]*)?|o[34](?:[.\-_a-z0-9]*)?|claude-(?:opus-|sonnet-|haiku-)?4(?:[.\-_a-z0-9]*)?|claude-3[.-]7(?:[.\-_a-z0-9]*)?|gemini-(?:2\.5|3(?:\.\d+)?)(?:[.\-_a-z0-9]*)?|deepseek-(?:r1|v3|v4)(?:[.\-_a-z0-9]*)?|doubao-seed(?:[.\-_a-z0-9]*)?|doubao-1[.-]5(?:[.\-_a-z0-9]*)?|qwen3(?:[.\-_a-z0-9]*)?|qwq(?:[.\-_a-z0-9]*)?|grok-[34](?:[.\-_a-z0-9]*)?|kimi-k2(?:[.\-_a-z0-9]*)?|glm-(?:4\.[567]|5)(?:[.\-_a-z0-9]*)?)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FlagshipPattern();

    public static bool IsLatestFlagshipModel(string? modelId)
    {
        var raw = (modelId ?? string.Empty).Trim();
        if (raw.Length == 0) return false;
        return FlagshipPattern().IsMatch(raw);
    }

    public static bool IsValidModelId(string? modelId)
    {
        var raw = (modelId ?? string.Empty).Trim();
        return raw.Length is > 0 and <= 200
            && raw.All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' or '.' or ':' or '/' or '+');
    }

    public static string BuildCandidateKey(string platformId, string modelId)
        => $"{platformId}::{modelId.Trim()}";

    public static string BuildSlugPublicId(string modelId)
    {
        var raw = (modelId ?? string.Empty).Trim().ToLowerInvariant();
        if (raw.Length == 0) return string.Empty;
        // 保留厂商最后一段或将 '/' 替换为 '-'，避免路径冲突。
        var normalized = raw.Replace('/', '-').Replace(':', '-').Replace(' ', '-');
        normalized = Regex.Replace(normalized, @"[^a-z0-9._-]+", "-").Trim('-');
        return normalized.Length > 120 ? normalized[..120].TrimEnd('-') : normalized;
    }

    public static string InferModelType(string modelId, IReadOnlyCollection<string>? capabilities)
    {
        var caps = (capabilities ?? Array.Empty<string>())
            .Select(c => c.Trim().ToLowerInvariant())
            .ToHashSet(StringComparer.Ordinal);
        if (caps.Contains("video_generation")) return "video_generation";
        if (caps.Contains("image_generation")) return "image_generation";
        if (caps.Contains("embedding")) return "embedding";
        if (caps.Contains("rerank")) return "rerank";
        if (caps.Contains("asr")) return "asr";
        if (caps.Contains("tts")) return "tts";

        var inferred = ProviderPresets.InferCapabilities(modelId);
        if (inferred.Contains("video_generation", StringComparer.OrdinalIgnoreCase)) return "video_generation";
        if (inferred.Contains("image_generation", StringComparer.OrdinalIgnoreCase)) return "image_generation";
        if (inferred.Contains("embedding", StringComparer.OrdinalIgnoreCase)) return "embedding";
        if (inferred.Contains("rerank", StringComparer.OrdinalIgnoreCase)) return "rerank";
        if (inferred.Contains("asr", StringComparer.OrdinalIgnoreCase)) return "asr";
        if (inferred.Contains("tts", StringComparer.OrdinalIgnoreCase)) return "tts";
        return "chat";
    }

    public static (int Rank, string Reason) ComputeRecommendation(
        string modelId,
        long? createdEpoch,
        bool hasPricing,
        bool isFlagship)
    {
        var lower = (modelId ?? string.Empty).ToLowerInvariant();
        var rank = isFlagship ? 10 : 80;
        if (lower.Contains("gpt-6") || lower.Contains("claude-opus-4") || lower.Contains("gemini-3")) rank -= 4;
        else if (lower.Contains("gpt-5") || lower.Contains("claude-sonnet-4") || lower.Contains("gemini-2.5") || lower.Contains("deepseek-r1") || lower.Contains("doubao-seed")) rank -= 2;
        if (hasPricing) rank -= 1;
        if (createdEpoch is > 0)
        {
            var ageDays = (DateTimeOffset.UtcNow.ToUnixTimeSeconds() - createdEpoch.Value) / 86400.0;
            if (ageDays is >= 0 and <= 90) rank -= 2;
            else if (ageDays is > 90 and <= 180) rank -= 1;
        }
        rank = Math.Clamp(rank, 1, 999);

        var reason = isFlagship
            ? (hasPricing ? "最新主流旗舰型号（已含定价）" : "最新主流旗舰型号")
            : (hasPricing ? "上游新发现（已含定价）" : "上游新发现模型");
        return (rank, reason);
    }
}

// ── 自动发现同步核心服务 ─────────────────────────────────────────────────

public sealed class PinnedModelAutoSyncService
{
    public const string StateCollection = "llmgw_pinned_sync_state";
    private const string Section = "LlmGateway:PinnedModelAutoSync";

    private readonly IMongoDatabase _gateway;
    private readonly UpstreamProxyService _proxies;
    private readonly IConfiguration _config;
    private readonly string _internalTenantId;
    private readonly ILogger<PinnedModelAutoSyncService> _logger;
    private readonly HttpClient _http;

    public PinnedModelAutoSyncService(
        IMongoDatabase gateway,
        UpstreamProxyService proxies,
        IConfiguration config,
        string internalTenantId,
        ILogger<PinnedModelAutoSyncService> logger)
    {
        _gateway = gateway;
        _proxies = proxies;
        _config = config;
        _internalTenantId = internalTenantId;
        _logger = logger;
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(8) };
    }

    public bool IsEnabled => _config.GetValue<bool>(Section + ":Enabled", true);
    public int IntervalHours => Math.Clamp(_config.GetValue<int>(Section + ":IntervalHours", 24), 1, 168);

    private IMongoCollection<BsonDocument> StateCol => _gateway.GetCollection<BsonDocument>(StateCollection);
    private IMongoCollection<BsonDocument> PlatformsCol => _gateway.GetCollection<BsonDocument>("llmgw_platforms");
    private IMongoCollection<BsonDocument> ModelsCol => _gateway.GetCollection<BsonDocument>("llmgw_models");
    private IMongoCollection<BsonDocument> LogicalCol => _gateway.GetCollection<BsonDocument>("llmgw_logical_models");
    private IMongoCollection<BsonDocument> OfferingsCol => _gateway.GetCollection<BsonDocument>("llmgw_model_offerings");
    private IMongoCollection<BsonDocument> AdvisoryCol => _gateway.GetCollection<BsonDocument>(ModelAdvisoryCatalogWorker.Collection);
    private IMongoCollection<BsonDocument> AuditsCol => _gateway.GetCollection<BsonDocument>("llmgw_operation_audits");

    public async Task<PinnedSyncPreviewDto> PreviewAsync(
        string tenantId,
        bool refreshUpstream,
        CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var tenantFilter = fb.Eq("TenantId", tenantId);

        var state = await StateCol.Find(fb.Eq("_id", tenantId)).FirstOrDefaultAsync(ct);
        var platforms = await PlatformsCol.Find(tenantFilter & fb.Eq("Enabled", true)).ToListAsync(ct);
        var physicalModels = await ModelsCol.Find(tenantFilter & fb.Eq("Enabled", true)).ToListAsync(ct);
        var logicalModels = await LogicalCol.Find(tenantFilter).ToListAsync(ct);
        var offerings = await OfferingsCol.Find(tenantFilter).ToListAsync(ct);
        var advisories = await AdvisoryCol.Find(tenantFilter).ToListAsync(ct);

        var exposedPublicIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var l in logicalModels)
        {
            var pid = l.AsNullableString("PublicId");
            if (!string.IsNullOrWhiteSpace(pid)) exposedPublicIds.Add(pid.Trim());
            var norm = l.AsNullableString("PublicIdNormalized");
            if (!string.IsNullOrWhiteSpace(norm)) exposedPublicIds.Add(norm.Trim());
            if (l.TryGetValue("Aliases", out var av) && av.IsBsonArray)
            {
                foreach (var a in av.AsBsonArray.Where(x => x.IsString))
                    exposedPublicIds.Add(a.AsString.Trim());
            }
        }

        // 记录已经被绑定为 pinned_model 线路的 (TargetId, UpstreamModelId) 防止重复推荐
        var pinnedLogicalIds = logicalModels
            .Where(l => string.Equals(l.AsNullableString("CatalogTier"), GatewayModelCatalogPolicy.PinnedModel, StringComparison.OrdinalIgnoreCase))
            .Select(l => l.GetStringOrEmpty("_id"))
            .ToHashSet(StringComparer.Ordinal);
        var exposedModelDocIds = new HashSet<string>(StringComparer.Ordinal);
        var exposedUpstreamNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var o in offerings.Where(x => pinnedLogicalIds.Contains(x.GetStringOrEmpty("LogicalModelId"))))
        {
            if (string.Equals(o.AsNullableString("TargetKind"), "exchange", StringComparison.OrdinalIgnoreCase)) continue;
            var tid = o.GetStringOrEmpty("TargetId");
            if (tid.Length > 0) exposedModelDocIds.Add(tid);
            var up = o.AsNullableString("UpstreamModelId");
            if (!string.IsNullOrWhiteSpace(up)) exposedUpstreamNames.Add(up.Trim());
        }

        var platformById = platforms.ToDictionary(p => p.GetStringOrEmpty("_id"), StringComparer.Ordinal);
        var physicalByKey = new Dictionary<string, BsonDocument>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in physicalModels)
        {
            var pid = m.GetStringOrEmpty("PlatformId");
            var mName = m.GetStringOrEmpty("ModelName").Trim();
            if (pid.Length > 0 && mName.Length > 0)
                physicalByKey.TryAdd(PinnedModelCatalogRules.BuildCandidateKey(pid, mName), m);
        }

        var candidatesByKey = new Dictionary<string, PinnedSyncCandidateDto>(StringComparer.OrdinalIgnoreCase);
        var warnings = new List<string>();

        void Consider(
            BsonDocument platform,
            string modelId,
            BsonDocument? physicalDoc,
            long? createdEpoch,
            IReadOnlyCollection<string>? suggestedCaps,
            decimal? inputPrice,
            decimal? outputPrice,
            string source)
        {
            if (!PinnedModelCatalogRules.IsValidModelId(modelId)) return;
            var trimmedModel = modelId.Trim();
            var platformId = platform.GetStringOrEmpty("_id");
            var platformName = platform.AsNullableString("Name") ?? platformId;
            var slugPublicId = PinnedModelCatalogRules.BuildSlugPublicId(trimmedModel);
            if (slugPublicId.Length == 0) return;

            if (exposedPublicIds.Contains(slugPublicId)
                || exposedPublicIds.Contains(trimmedModel)
                || exposedUpstreamNames.Contains(trimmedModel)
                || (physicalDoc is not null && exposedModelDocIds.Contains(physicalDoc.GetStringOrEmpty("_id"))))
            {
                return;
            }

            var caps = (suggestedCaps ?? Array.Empty<string>())
                .Select(LogicalModelCapabilityPolicy.TryCanonicalize)
                .Where(x => !string.IsNullOrWhiteSpace(x))
                .Select(x => x!)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            if (caps.Count == 0)
            {
                caps = ProviderPresets.InferCapabilities(trimmedModel)
                    .Select(LogicalModelCapabilityPolicy.TryCanonicalize)
                    .Where(x => !string.IsNullOrWhiteSpace(x))
                    .Select(x => x!)
                    .Distinct(StringComparer.Ordinal)
                    .ToList();
            }

            var hasPricing = inputPrice is > 0 || outputPrice is > 0
                || physicalDoc?.AsNullableDecimal("InputPricePerMillion") is > 0
                || physicalDoc?.AsNullableDecimal("OutputPricePerMillion") is > 0
                || physicalDoc?.AsNullableDecimal("PricePerCall") is > 0;
            var isFlagship = PinnedModelCatalogRules.IsLatestFlagshipModel(trimmedModel);
            var (rank, reason) = PinnedModelCatalogRules.ComputeRecommendation(trimmedModel, createdEpoch, hasPricing, isFlagship);
            var modelType = PinnedModelCatalogRules.InferModelType(trimmedModel, caps);
            var key = PinnedModelCatalogRules.BuildCandidateKey(platformId, trimmedModel);

            var candidate = new PinnedSyncCandidateDto
            {
                Key = key,
                PlatformId = platformId,
                PlatformName = platformName,
                ModelId = trimmedModel,
                PhysicalModelDocId = physicalDoc?.GetStringOrEmpty("_id"),
                SuggestedPublicId = slugPublicId,
                DisplayName = physicalDoc?.AsNullableString("Name") is { Length: > 0 } dn ? dn : trimmedModel,
                ModelType = modelType,
                Capabilities = caps.Count > 0 ? caps : new List<string> { modelType == "chat" ? "chat" : modelType },
                IsFlagship = isFlagship,
                RecommendedRank = rank,
                Reason = reason,
                HasPricing = hasPricing,
                InputPricePerMillion = inputPrice ?? physicalDoc?.AsNullableDecimal("InputPricePerMillion"),
                OutputPricePerMillion = outputPrice ?? physicalDoc?.AsNullableDecimal("OutputPricePerMillion"),
                PublishedAtEpoch = createdEpoch,
                Source = source,
            };

            if (!candidatesByKey.TryGetValue(key, out var existing)
                || (candidate.PhysicalModelDocId is not null && existing.PhysicalModelDocId is null)
                || (candidate.HasPricing && !existing.HasPricing))
            {
                candidatesByKey[key] = candidate;
            }
        }

        // 1) 已登记物理型号（llmgw_models）
        foreach (var m in physicalModels)
        {
            var pid = m.GetStringOrEmpty("PlatformId");
            if (!platformById.TryGetValue(pid, out var platform)) continue;
            var modelId = m.GetStringOrEmpty("ModelName");
            var caps = m.TryGetValue("Capabilities", out var cv) && cv.IsBsonArray
                ? cv.AsBsonArray.Where(x => x.IsString).Select(x => x.AsString).ToArray()
                : Array.Empty<string>();
            Consider(platform, modelId, m, null, caps,
                m.AsNullableDecimal("InputPricePerMillion"),
                m.AsNullableDecimal("OutputPricePerMillion"),
                "registered_model");
        }

        // 2) ModelAdvisoryCatalogWorker 每日缓存
        foreach (var snap in advisories)
        {
            var pid = snap.AsNullableString("ProviderId") ?? snap.GetStringOrEmpty("_id");
            if (!platformById.TryGetValue(pid, out var platform)) continue;
            if (!snap.TryGetValue("Models", out var mv) || !mv.IsBsonArray) continue;
            foreach (var item in mv.AsBsonArray.Where(x => x.IsBsonDocument))
            {
                var doc = item.AsBsonDocument;
                var modelId = doc.GetStringOrEmpty("ModelId");
                long? created = doc.TryGetValue("Created", out var cVal) && cVal.IsInt64 ? cVal.AsInt64 : null;
                var caps = doc.TryGetValue("SuggestedCapabilities", out var sc) && sc.IsBsonArray
                    ? sc.AsBsonArray.Where(x => x.IsString).Select(x => x.AsString).ToArray()
                    : Array.Empty<string>();
                physicalByKey.TryGetValue(PinnedModelCatalogRules.BuildCandidateKey(pid, modelId), out var pDoc);
                Consider(platform, modelId, pDoc, created, caps, null, null, pDoc is null ? "advisory_cache" : "registered_model");
            }
        }

        // 3) 按需实时拉取上游 /v1/models（容错不阻断整份预览）
        if (refreshUpstream)
        {
            foreach (var platform in platforms)
            {
                var pType = platform.AsNullableString("PlatformType") ?? string.Empty;
                var apiUrl = platform.AsNullableString("ApiUrl") ?? string.Empty;
                if (string.IsNullOrWhiteSpace(apiUrl)
                    || string.Equals(pType, "claude", StringComparison.OrdinalIgnoreCase))
                    continue;
                if (string.Equals(tenantId, _internalTenantId, StringComparison.Ordinal) == false)
                {
                    // 外部租户仅拉取官方 HTTPS 预设域名，避免 SSRF 探测内网地址
                    if (!Uri.TryCreate(apiUrl, UriKind.Absolute, out var u) || u.Scheme != "https")
                        continue;
                }
                try
                {
                    var probeUrl = ProviderPresets.ResolveModelsUrl(apiUrl);
                    var keyRes = GwApiKeyCrypto.Decrypt(platform.AsNullableString("ApiKeyEncrypted"), _config);
                    if (!keyRes.Success || string.IsNullOrWhiteSpace(keyRes.PlainText)) continue;

                    using var req = new HttpRequestMessage(HttpMethod.Get, probeUrl);
                    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", keyRes.PlainText);
                    var httpCtx = new DefaultHttpContext();
                    httpCtx.Items[TenantAccess.ItemKey] = new TenantAccessContext(
                        tenantId, "", tenantId == _internalTenantId, "system", "pinned-auto-sync", "", 0, "admin", []);
                    var proxyCfg = await _proxies.TryResolveAsync(httpCtx, platform);
                    using var client = proxyCfg.Error is null ? _proxies.CreateClient(httpCtx, proxyCfg.Proxy) : null;
                    using var resp = await (client ?? _http).SendAsync(req, ct);
                    if (!resp.IsSuccessStatusCode)
                    {
                        warnings.Add($"{platform.AsNullableString("Name") ?? platform.GetStringOrEmpty("_id")} 目录刷新返回 HTTP {(int)resp.StatusCode}");
                        continue;
                    }
                    var body = await resp.Content.ReadAsStringAsync(ct);
                    using var json = JsonDocument.Parse(body);
                    if (!json.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array) continue;
                    var pid = platform.GetStringOrEmpty("_id");
                    foreach (var el in data.EnumerateArray().Take(500))
                    {
                        if (el.ValueKind != JsonValueKind.Object || !el.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String) continue;
                        var modelId = idEl.GetString()!;
                        long? created = el.TryGetProperty("created", out var cr) && cr.ValueKind == JsonValueKind.Number && cr.TryGetInt64(out var crv) ? crv : null;
                        decimal? inP = null;
                        decimal? outP = null;
                        if (el.TryGetProperty("pricing", out var pr) && pr.ValueKind == JsonValueKind.Object)
                        {
                            var parsed = ProviderPresets.ReadPricing(System.Text.Json.Nodes.JsonNode.Parse(pr.GetRawText()));
                            if (parsed is not null)
                            {
                                inP = parsed.InputPricePerMillion;
                                outP = parsed.OutputPricePerMillion;
                            }
                        }
                        physicalByKey.TryGetValue(PinnedModelCatalogRules.BuildCandidateKey(pid, modelId), out var pDoc);
                        Consider(platform, modelId, pDoc, created, null, inP, outP, pDoc is null ? "upstream_live" : "registered_model");
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                catch (Exception ex)
                {
                    warnings.Add($"{platform.AsNullableString("Name") ?? platform.GetStringOrEmpty("_id")} 目录刷新跳过：{ex.GetType().Name}");
                }
            }
        }

        // 只保留：最新旗舰型号 OR 已登记在 llmgw_models 的模型 OR 已有定价的新模型，排序旗舰优先
        var ordered = candidatesByKey.Values
            .OrderByDescending(c => c.IsFlagship)
            .ThenBy(c => c.RecommendedRank)
            .ThenByDescending(c => c.PhysicalModelDocId is not null)
            .ThenByDescending(c => c.PublishedAtEpoch ?? 0)
            .ThenBy(c => c.ModelId, StringComparer.OrdinalIgnoreCase)
            .Take(200)
            .ToList();

        return new PinnedSyncPreviewDto
        {
            AutoSyncEnabled = IsEnabled,
            IntervalHours = IntervalHours,
            LastScanAt = state?.AsNullableUtcDateTime("LastScanAt")?.ToString("O"),
            LastSuccessAt = state?.AsNullableUtcDateTime("LastSuccessAt")?.ToString("O"),
            LastApplyAt = state?.AsNullableUtcDateTime("LastApplyAt")?.ToString("O"),
            TotalCandidates = ordered.Count,
            FlagshipCount = ordered.Count(c => c.IsFlagship),
            ScannedPlatforms = platforms.Count,
            Warnings = warnings,
            Candidates = ordered,
        };
    }

    public async Task<PinnedSyncApplyResultDto> ApplyAsync(
        string tenantId,
        TenantAccessContext? actor,
        PinnedSyncApplyRequestDto request,
        CancellationToken ct)
    {
        var preview = await PreviewAsync(tenantId, refreshUpstream: false, ct);
        var keySet = request.Keys?.Where(k => !string.IsNullOrWhiteSpace(k)).Select(k => k.Trim()).ToHashSet(StringComparer.OrdinalIgnoreCase);

        var selected = preview.Candidates.Where(c =>
        {
            if (keySet is { Count: > 0 }) return keySet.Contains(c.Key);
            if (request.SyncAll) return true;
            if (request.SyncAllFlagship) return c.IsFlagship;
            return false;
        }).ToList();

        var result = new PinnedSyncApplyResultDto();
        var now = DateTime.UtcNow;
        var fb = Builders<BsonDocument>.Filter;

        foreach (var cand in selected)
        {
            try
            {
                var publicId = cand.SuggestedPublicId;
                var normalized = publicId.ToLowerInvariant();
                var existingLogical = await LogicalCol.Find(fb.And(
                    fb.Eq("TenantId", tenantId),
                    fb.Or(
                        fb.Eq("PublicIdNormalized", normalized),
                        fb.Eq("PublicId", publicId)))).FirstOrDefaultAsync(ct);

                string logicalId;
                if (existingLogical is not null)
                {
                    logicalId = existingLogical.GetStringOrEmpty("_id");
                    result.SkippedExisting++;
                }
                else
                {
                    logicalId = $"gw-logical-{Guid.NewGuid():N}";
                    var capabilities = LogicalModelCapabilityPolicy.NormalizeDetailed(cand.ModelType, cand.Capabilities).Persisted;
                    var logicalDoc = new BsonDocument
                    {
                        { "_id", logicalId },
                        { "TenantId", tenantId },
                        { "PublicId", publicId },
                        { "PublicIdNormalized", normalized },
                        { "IdentityKind", "fixed" },
                        { "CatalogTier", GatewayModelCatalogPolicy.PinnedModel },
                        { "FallbackTargetPublicId", BsonNull.Value },
                        { "RecommendedRank", cand.RecommendedRank },
                        { "Deprecated", false },
                        { "Aliases", new BsonArray() },
                        { "IdentityKeys", new BsonArray { normalized } },
                        { "AliasRevision", 0 },
                        { "Name", cand.DisplayName },
                        { "ModelType", cand.ModelType },
                        { "Capabilities", new BsonArray(capabilities) },
                        { LogicalModelCapabilityPolicy.SchemaVersionField, LogicalModelCapabilityPolicy.SchemaVersion },
                        { "AllowedAppCallerCodes", new BsonArray() },
                        { "DefaultForAppCallerCodes", new BsonArray() },
                        { "RoutingStrategy", "priority" },
                        { "Enabled", true },
                        { "DisplayOrder", cand.IsFlagship ? 50 : 120 },
                        { "Description", $"自动发现同步自 {cand.PlatformName}（{cand.ModelId}）" },
                        { "CreatedAt", now },
                        { "UpdatedAt", now },
                    };
                    await LogicalCol.InsertOneAsync(logicalDoc, cancellationToken: ct);
                    result.CreatedLogicalModels++;
                }

                // 确保存在物理型号记录 llmgw_models
                var physicalId = cand.PhysicalModelDocId;
                if (string.IsNullOrWhiteSpace(physicalId))
                {
                    var foundPhys = await ModelsCol.Find(fb.And(
                        fb.Eq("TenantId", tenantId),
                        fb.Eq("PlatformId", cand.PlatformId),
                        fb.Eq("ModelNameNormalized", cand.ModelId.ToLowerInvariant()))).FirstOrDefaultAsync(ct);
                    if (foundPhys is not null)
                    {
                        physicalId = foundPhys.GetStringOrEmpty("_id");
                    }
                    else
                    {
                        physicalId = $"gw-model-{Guid.NewGuid():N}";
                        var physDoc = new BsonDocument
                        {
                            { "_id", physicalId },
                            { "TenantId", tenantId },
                            { "PlatformId", cand.PlatformId },
                            { "Name", cand.DisplayName },
                            { "ModelName", cand.ModelId },
                            { "ModelNameNormalized", cand.ModelId.ToLowerInvariant() },
                            { "ModelType", cand.ModelType },
                            { "Capabilities", new BsonArray(cand.Capabilities) },
                            { "Enabled", true },
                            { "Authority", "llm_gateway" },
                            { "SourceCollection", "pinned_auto_sync" },
                            { "AllowedOutsideCatalog", true },
                            { "AllowedOutsideCatalogBy", actor?.Username ?? "pinned-model-auto-sync" },
                            { "AllowedOutsideCatalogAt", now },
                            { "CreatedAt", now },
                            { "UpdatedAt", now },
                        };
                        if (cand.InputPricePerMillion is > 0) physDoc["InputPricePerMillion"] = cand.InputPricePerMillion.Value;
                        if (cand.OutputPricePerMillion is > 0) physDoc["OutputPricePerMillion"] = cand.OutputPricePerMillion.Value;
                        if (cand.HasPricing)
                        {
                            physDoc["PriceCurrency"] = "USD";
                            physDoc["PriceSource"] = "upstream";
                        }
                        await ModelsCol.InsertOneAsync(physDoc, cancellationToken: ct);
                        result.CreatedPhysicalModels++;
                    }
                }

                // 幂等绑定上游 offering
                var existingOffering = await OfferingsCol.Find(fb.And(
                    fb.Eq("TenantId", tenantId),
                    fb.Eq("LogicalModelId", logicalId),
                    fb.Eq("TargetId", physicalId))).FirstOrDefaultAsync(ct);
                if (existingOffering is null)
                {
                    var offeringDoc = new BsonDocument
                    {
                        { "_id", $"gw-off-{Guid.NewGuid():N}" },
                        { "TenantId", tenantId },
                        { "LogicalModelId", logicalId },
                        { "TargetKind", "model" },
                        { "TargetId", physicalId },
                        { "UpstreamModelId", cand.ModelId },
                        { "Priority", 100 },
                        { "Weight", 100 },
                        { "Enabled", true },
                        { "HealthStatus", 0 },
                        { "ConsecutiveFailures", 0 },
                        { "ConsecutiveSuccesses", 0 },
                        { "CreatedAt", now },
                        { "UpdatedAt", now },
                    };
                    await OfferingsCol.InsertOneAsync(offeringDoc, cancellationToken: ct);
                    result.CreatedOfferings++;
                }

                result.SyncedPublicIds.Add(publicId);
            }
            catch (MongoWriteException ex) when (ex.WriteError?.Category == ServerErrorCategory.DuplicateKey)
            {
                result.SkippedExisting++;
            }
            catch (Exception ex)
            {
                result.Errors.Add($"{cand.ModelId}：{ex.Message}");
            }
        }

        await StateCol.UpdateOneAsync(
            fb.Eq("_id", tenantId),
            Builders<BsonDocument>.Update
                .SetOnInsert("TenantId", tenantId)
                .Set("LastApplyAt", now)
                .Set("LastAppliedCount", result.CreatedLogicalModels),
            new UpdateOptions { IsUpsert = true },
            ct);

        await AuditsCol.InsertOneAsync(new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "TenantId", tenantId },
            { "Action", "logical-model.pinned_auto_sync" },
            { "TargetType", "llmgw_logical_model" },
            { "TargetId", tenantId },
            { "TargetName", "对外原始型号一键同步" },
            { "ActorUserId", actor?.UserId ?? "system" },
            { "ActorUsername", actor?.Username ?? "pinned-model-auto-sync" },
            { "Success", result.Errors.Count == 0 },
            { "Changes", new BsonDocument
                {
                    { "createdLogicalModels", result.CreatedLogicalModels },
                    { "createdPhysicalModels", result.CreatedPhysicalModels },
                    { "createdOfferings", result.CreatedOfferings },
                    { "skippedExisting", result.SkippedExisting },
                    { "syncedPublicIds", new BsonArray(result.SyncedPublicIds) },
                    { "errors", new BsonArray(result.Errors) },
                } },
            { "CreatedAt", now },
        }, cancellationToken: ct);

        result.Message = $"已同步 {result.CreatedLogicalModels} 个新对外原始型号（新建物理型号 {result.CreatedPhysicalModels}、绑定线路 {result.CreatedOfferings}、跳过已存在 {result.SkippedExisting}）"
            + (result.Errors.Count > 0 ? $"，失败 {result.Errors.Count} 项" : string.Empty);
        return result;
    }

    public async Task RunScheduledTickAsync(CancellationToken ct)
    {
        if (!IsEnabled) return;
        var fb = Builders<BsonDocument>.Filter;
        var tenantIds = (await PlatformsCol
            .DistinctAsync<string>("TenantId", fb.Eq("Enabled", true), cancellationToken: ct))
            .ToList();
        if (!tenantIds.Contains(_internalTenantId, StringComparer.Ordinal))
            tenantIds.Add(_internalTenantId);

        foreach (var tid in tenantIds.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.Ordinal))
        {
            await ScanTenantWithLeaseAsync(tid, ct);
        }
    }

    private async Task ScanTenantWithLeaseAsync(string tenantId, CancellationToken ct)
    {
        var fb = Builders<BsonDocument>.Filter;
        var now = DateTime.UtcNow;
        var token = Guid.NewGuid().ToString("N");
        var key = fb.Eq("_id", tenantId);

        await StateCol.UpdateOneAsync(
            key,
            Builders<BsonDocument>.Update.SetOnInsert("TenantId", tenantId),
            new UpdateOptions { IsUpsert = true },
            ct);

        var nextDue = now.AddHours(-IntervalHours);
        var dueFilter = fb.Or(fb.Exists("LastScanAt", false), fb.Lte("LastScanAt", nextDue));
        var unlockedFilter = fb.Or(fb.Exists("LeaseUntil", false), fb.Lte("LeaseUntil", now));

        var claimed = await StateCol.UpdateOneAsync(
            key & dueFilter & unlockedFilter,
            Builders<BsonDocument>.Update
                .Set("LeaseToken", token)
                .Set("LeaseUntil", now.AddMinutes(3))
                .Set("LastScanAt", now),
            cancellationToken: ct);
        if (claimed.ModifiedCount == 0) return;

        try
        {
            var refreshUpstream = _config.GetValue<bool>(Section + ":RefreshUpstreamCatalog", true);
            var preview = await PreviewAsync(tenantId, refreshUpstream, ct);
            await StateCol.UpdateOneAsync(
                key & fb.Eq("LeaseToken", token),
                Builders<BsonDocument>.Update
                    .Set("LastSuccessAt", DateTime.UtcNow)
                    .Set("LastDiscoveredCount", preview.TotalCandidates)
                    .Set("LastFlagshipCount", preview.FlagshipCount)
                    .Unset("LastError")
                    .Unset("LeaseToken")
                    .Unset("LeaseUntil"),
                cancellationToken: ct);

            if (_config.GetValue<bool>(Section + ":AutoApplyFlagship", false) && preview.FlagshipCount > 0)
            {
                await ApplyAsync(tenantId, null, new PinnedSyncApplyRequestDto { SyncAllFlagship = true }, ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "[PinnedModelAutoSync] 定时巡检失败 TenantId={TenantId}", tenantId);
            await StateCol.UpdateOneAsync(
                key & fb.Eq("LeaseToken", token),
                Builders<BsonDocument>.Update
                    .Set("LastError", ex.GetType().Name)
                    .Unset("LeaseToken")
                    .Unset("LeaseUntil"),
                cancellationToken: ct);
        }
    }
}

// ── 定时巡检 Worker ──────────────────────────────────────────────────────

public sealed class PinnedModelAutoSyncWorker(
    PinnedModelAutoSyncService service,
    ILogger<PinnedModelAutoSyncWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(45), stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(30));
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await service.RunScheduledTickAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "[PinnedModelAutoSyncWorker] 巡检周期异常");
            }

            try
            {
                if (!await timer.WaitForNextTickAsync(stoppingToken))
                    break;
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }
}

// ── DI 与端点注册 ────────────────────────────────────────────────────────

public static class PinnedModelAutoSyncEndpoints
{
    public static IServiceCollection AddPinnedModelAutoSync(
        this IServiceCollection services,
        IMongoDatabase gatewayDatabase,
        IConfiguration configuration,
        string internalTenantId)
    {
        services.AddSingleton(sp => new PinnedModelAutoSyncService(
            gatewayDatabase,
            new UpstreamProxyService(gatewayDatabase, configuration, internalTenantId),
            configuration,
            internalTenantId,
            sp.GetRequiredService<ILogger<PinnedModelAutoSyncService>>()));
        services.AddHostedService<PinnedModelAutoSyncWorker>();
        return services;
    }

    public static void MapPinnedModelAutoSyncEndpoints(
        this WebApplication app,
        JsonSerializerOptions jsonOptions)
    {
        app.MapGet("/gw/logical-models/pinned-sync/preview", async (
            HttpContext http,
            bool? refresh,
            PinnedModelAutoSyncService service) =>
        {
            var access = TenantAccess.GetRequired(http);
            var data = await service.PreviewAsync(access.TenantId, refresh == true, http.RequestAborted);
            return Results.Json(ApiEnvelope<PinnedSyncPreviewDto>.Ok(data), jsonOptions);
        }).RequireAuthorization("LogsRead");

        app.MapPost("/gw/logical-models/pinned-sync/apply", async (
            HttpContext http,
            [FromBody] PinnedSyncApplyRequestDto? body,
            PinnedModelAutoSyncService service) =>
        {
            var access = TenantAccess.GetRequired(http);
            var req = body ?? new PinnedSyncApplyRequestDto();
            if (!req.SyncAll && !req.SyncAllFlagship && (req.Keys is null || req.Keys.Count == 0))
            {
                return Results.Json(
                    ApiEnvelope<object>.Fail("EMPTY_SELECTION", "请至少勾选一个要同步的型号，或选择全量/旗舰同步。"),
                    jsonOptions, statusCode: 400);
            }
            var result = await service.ApplyAsync(access.TenantId, access, req, http.RequestAborted);
            return Results.Json(ApiEnvelope<PinnedSyncApplyResultDto>.Ok(result), jsonOptions);
        }).RequireAuthorization("ConfigWrite");
    }
}
