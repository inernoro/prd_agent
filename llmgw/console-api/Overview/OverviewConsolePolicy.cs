using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace PrdAgent.LlmGw.Overview;

public sealed record OverviewRangeSpec(
    string Range,
    TimeSpan Duration,
    string PeriodLabel,
    int TrafficBuckets,
    int SparkBuckets);

public sealed record OverviewKpiDto(
    string Key,
    string Label,
    string Value,
    string? Unit,
    string Delta,
    string? Tone,
    IReadOnlyList<double> Series);

public sealed record OverviewTrafficBucketDto(
    string Label,
    long Ok,
    long Err,
    string FromIso = "",
    string ToIso = "");

public sealed record OverviewBucketCostDto(
    string Currency,
    decimal Amount,
    long PricedRequests);

public sealed record OverviewBucketRankItemDto(
    string Key,
    string Label,
    long Requests,
    long Failed,
    decimal? CostUsd,
    decimal? CostCny);

public sealed record OverviewBucketStatusCodeDto(
    string Code,
    string Label,
    long Count);

public sealed record OverviewBucketDetailDto(
    string From,
    string To,
    long TotalRequests,
    long SucceededRequests,
    long FailedRequests,
    long OtherRequests,
    IReadOnlyList<OverviewBucketCostDto> Costs,
    IReadOnlyList<OverviewBucketRankItemDto> TopCallers,
    IReadOnlyList<OverviewBucketRankItemDto> TopModels,
    IReadOnlyList<OverviewBucketStatusCodeDto> FailureReasons);

public sealed record OverviewTodoCandidate(
    string Tone,
    int CategoryOrder,
    long ImpactScore,
    string Title,
    string Desc,
    string When,
    string To);

public sealed record OverviewTodoDto(
    string Tone,
    string Title,
    string Desc,
    string When,
    string To);

public sealed record OverviewRecentDto(
    string Id,
    string RequestId,
    string StartedAt,
    string Time,
    string Caller,
    string Model,
    bool Ok,
    string Result,
    string Ms,
    string Cost,
    string? CallerCode = null);

public sealed record OverviewDistItemDto(
    string Name,
    int Pct,
    string? Code = null);

public sealed record OverviewDistributionDto(
    IReadOnlyList<OverviewDistItemDto> Caller,
    IReadOnlyList<OverviewDistItemDto> Model,
    IReadOnlyList<OverviewDistItemDto> Identity,
    IReadOnlyList<OverviewDistItemDto> Key);

public sealed record OverviewTrustDto(
    long Priced,
    long Unpriced,
    long Unreconciled);

public sealed record OverviewUpstreamHealthDto(
    string Id,
    string Name,
    bool Ok);

public sealed record OverviewHealthDto(
    string StatusText,
    bool Ok,
    long LatencyMs,
    string Version,
    IReadOnlyList<OverviewUpstreamHealthDto> Upstreams);

public sealed record OverviewAnomalyBannerDto(
    string ClusterKey,
    string CallerCode,
    string CallerDisplayName,
    string CauseCode,
    string ShortLabel,
    string OwnerLabel,
    string OwnerTone,
    int FailureCount,
    int WindowMinutes,
    double FailureRatePercent,
    string Headline,
    string Detail,
    string LogsHref,
    string? ActionLabel,
    string? ActionTo);

public sealed record OverviewConsoleResponseDto(
    string Range,
    string TenantName,
    string From,
    string To,
    IReadOnlyList<string> AxisLabels,
    bool CanReadRecentRequests,
    IReadOnlyList<OverviewKpiDto> Kpis,
    IReadOnlyList<OverviewTrafficBucketDto> Traffic,
    IReadOnlyList<OverviewTodoDto> Todos,
    IReadOnlyList<OverviewRecentDto> Recent,
    OverviewDistributionDto Distribution,
    OverviewTrustDto Trust,
    OverviewHealthDto Health,
    OverviewAnomalyBannerDto? AnomalyBanner = null);

/// <summary>
/// 控制台 A3 概览页的纯计算与聚合判据（B8）。
/// 与 Mongo / HttpContext 解耦，确保待办排序截断、环比计算、四维分布「其他 N 个」聚合与身份脱敏均可独立单测。
/// </summary>
public static class OverviewConsolePolicy
{
    public const string CostStatusPriced = "priced";
    public const string CostStatusUnpriced = "unpriced";
    public const string CostStatusStaleCurrency = "stale_currency";
    public const string CostStatusNoUsage = "no_usage";
    public const string BillingCurrency = "USD";

    public static readonly IReadOnlyList<string> ExcludedRequestPurposes =
    [
        "key-verification",
        "model-test",
    ];

    private static readonly TimeSpan ChinaOffset = TimeSpan.FromHours(8);

    public static bool IsExcludedTestOrProbeTraffic(bool? isHealthProbe, string? requestPurpose)
    {
        if (isHealthProbe == true) return true;
        if (string.IsNullOrWhiteSpace(requestPurpose)) return false;
        var normalized = requestPurpose.Trim();
        return ExcludedRequestPurposes.Any(x => string.Equals(x, normalized, StringComparison.OrdinalIgnoreCase));
    }

    public static bool TryParseRange(string? rawRange, out OverviewRangeSpec spec)
    {
        var normalized = string.IsNullOrWhiteSpace(rawRange)
            ? "24h"
            : rawRange.Trim().ToLowerInvariant();

        switch (normalized)
        {
            case "24h":
            case "1d":
                spec = new OverviewRangeSpec("24h", TimeSpan.FromHours(24), "较前一日", TrafficBuckets: 24, SparkBuckets: 16);
                return true;
            case "7d":
                spec = new OverviewRangeSpec("7d", TimeSpan.FromDays(7), "较前 7 天", TrafficBuckets: 14, SparkBuckets: 14);
                return true;
            case "30d":
                spec = new OverviewRangeSpec("30d", TimeSpan.FromDays(30), "较前 30 天", TrafficBuckets: 30, SparkBuckets: 15);
                return true;
            default:
                spec = new OverviewRangeSpec("24h", TimeSpan.FromHours(24), "较前一日", TrafficBuckets: 24, SparkBuckets: 16);
                return false;
        }
    }

    /// <summary>
    /// 待办排序与截断：严格按严重度 err &gt; warn，同严重度按类别顺序与影响规模排序，最多保留 maxItems（默认 3）条。
    /// </summary>
    public static List<OverviewTodoDto> SelectTopTodos(
        IEnumerable<OverviewTodoCandidate> candidates,
        int maxItems = 3)
    {
        if (maxItems <= 0) return [];

        return candidates
            .Select(c => c with { Tone = string.Equals(c.Tone, "err", StringComparison.OrdinalIgnoreCase) ? "err" : "warn" })
            .OrderBy(c => c.Tone == "err" ? 0 : 1)
            .ThenBy(c => c.CategoryOrder)
            .ThenByDescending(c => c.ImpactScore)
            .ThenBy(c => c.Title, StringComparer.Ordinal)
            .Take(maxItems)
            .Select(c => new OverviewTodoDto(c.Tone, c.Title, c.Desc, c.When, c.To))
            .ToList();
    }

    /// <summary>
    /// 四维调用分布聚合：合并同键项，取前 topCount（默认 3）项 +「其他 N &lt;otherUnit&gt;」，
    /// 并用最大余数法分配整数百分比，确保非空结果百分比之和恒为 100%。
    /// </summary>
    public static List<OverviewDistItemDto> BuildDistribution(
        IEnumerable<(string Key, string Label, long Count)> rawGroups,
        string otherUnit,
        int topCount = 3)
    {
        var merged = rawGroups
            .Where(x => !string.IsNullOrWhiteSpace(x.Key) && x.Count > 0)
            .GroupBy(x => x.Key.Trim(), StringComparer.OrdinalIgnoreCase)
            .Select(g =>
            {
                var label = g.Select(x => x.Label?.Trim())
                    .FirstOrDefault(x => !string.IsNullOrWhiteSpace(x)) ?? g.Key;
                return (Key: g.Key, Label: label!, Count: g.Sum(x => x.Count));
            })
            .Where(x => x.Count > 0)
            .OrderByDescending(x => x.Count)
            .ThenBy(x => x.Label, StringComparer.OrdinalIgnoreCase)
            .ToList();

        if (merged.Count == 0) return [];

        var total = merged.Sum(x => x.Count);
        if (total <= 0) return [];

        var effectiveTop = Math.Max(1, topCount);
        var buckets = new List<(string Name, long Count, string? Code)>();
        if (merged.Count <= effectiveTop)
        {
            foreach (var item in merged)
                buckets.Add((item.Label, item.Count, item.Key));
        }
        else
        {
            foreach (var item in merged.Take(effectiveTop))
                buckets.Add((item.Label, item.Count, item.Key));

            var restCount = merged.Count - effectiveTop;
            var restCalls = merged.Skip(effectiveTop).Sum(x => x.Count);
            buckets.Add(($"其他 {restCount} {otherUnit}", restCalls, null));
        }

        var exacts = buckets.Select(b => b.Count * 100.0 / total).ToArray();
        var floors = exacts.Select(v => (int)Math.Floor(v)).ToArray();
        var remainder = 100 - floors.Sum();

        if (remainder > 0)
        {
            var indices = Enumerable.Range(0, buckets.Count)
                .OrderByDescending(i => exacts[i] - floors[i])
                .ThenByDescending(i => buckets[i].Count)
                .ThenBy(i => i)
                .Take(remainder);
            foreach (var idx in indices)
                floors[idx] += 1;
        }

        return buckets
            .Select((b, idx) => new OverviewDistItemDto(b.Name, floors[idx], b.Code))
            .ToList();
    }

    /// <summary>
    /// 身份标识不可逆脱敏：任何非空用户标识一律归一后提取 SHA-256 短指纹（u-xxxxxx），
    /// 严禁透出邮箱、手机号或明文姓名。
    /// </summary>
    public static string? MaskIdentity(string? rawUserId)
    {
        if (string.IsNullOrWhiteSpace(rawUserId)) return null;
        var normalized = rawUserId.Trim().ToLowerInvariant();
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(normalized));
        var hex6 = Convert.ToHexString(hash.AsSpan(0, 3)).ToLowerInvariant();
        return $"u-{hex6}";
    }

    public static long? Percentile95(IReadOnlyList<long> sortedValues)
    {
        if (sortedValues.Count == 0) return null;
        var index = Math.Clamp((int)Math.Ceiling(sortedValues.Count * 0.95d) - 1, 0, sortedValues.Count - 1);
        return sortedValues[index];
    }

    /// <summary>
    /// 耗时分桶（与 MongoDB 聚合管线 ovDurBucket 同源）：
    /// 10s 内保持 10ms 精度、60s 内 50ms、300s 内 250ms、更长 1000ms，
    /// 避免超大流量下向内存回传百万条原始耗时值，同时保持 P95 高精度。
    /// </summary>
    public static long BucketDurationMs(long durationMs)
    {
        if (durationMs <= 0) return 0;
        if (durationMs < 10_000) return durationMs / 10 * 10;
        if (durationMs < 60_000) return durationMs / 50 * 50;
        if (durationMs < 300_000) return durationMs / 250 * 250;
        return durationMs / 1000 * 1000;
    }

    public static long? ComputePercentile95FromHistogram(IEnumerable<(long DurationBucketMs, long Count)> histogram)
    {
        var ordered = histogram
            .Where(x => x.Count > 0 && x.DurationBucketMs >= 0)
            .GroupBy(x => x.DurationBucketMs)
            .Select(g => (DurationMs: g.Key, Count: g.Sum(x => x.Count)))
            .OrderBy(x => x.DurationMs)
            .ToList();

        if (ordered.Count == 0) return null;
        var total = ordered.Sum(x => x.Count);
        if (total <= 0) return null;

        var targetIndex = Math.Clamp((long)Math.Ceiling(total * 0.95d) - 1L, 0L, total - 1L);
        long cumulative = 0;
        foreach (var entry in ordered)
        {
            cumulative += entry.Count;
            if (cumulative > targetIndex)
                return entry.DurationMs;
        }
        return ordered[^1].DurationMs;
    }

    /// <summary>
    /// 概览缓存键必须严格隔离租户、内部租户标记、角色、LogsRead 权限、团队/个人范围与时间窗，严禁跨租户或跨角色串数据。
    /// </summary>
    public static string BuildOverviewCacheKey(
        string tenantId,
        bool isInternalTenant,
        string role,
        bool canReadRecentRequests,
        IReadOnlyList<string> teamIds,
        string userId,
        string? externalUserId,
        string range,
        bool isTenantWideRole)
    {
        var scope = isTenantWideRole
            ? "*"
            : $"u:{userId}:{externalUserId ?? string.Empty}|t:{string.Join(",", teamIds.OrderBy(x => x, StringComparer.Ordinal))}";
        return $"ovc|t:{tenantId}|int:{(isInternalTenant ? 1 : 0)}|r:{role}|logs:{(canReadRecentRequests ? 1 : 0)}|scope:{scope}|range:{range}";
    }

    public static OverviewKpiDto ComputeRequestKpi(
        long current,
        long previous,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        var value = current.ToString("#,##0", CultureInfo.InvariantCulture);
        string delta;
        if (current == 0 && previous == 0)
        {
            delta = "暂无调用";
        }
        else if (previous <= 0)
        {
            delta = $"{periodLabel} 新增 {current.ToString("#,##0", CultureInfo.InvariantCulture)}";
        }
        else
        {
            var pct = (current - previous) * 100.0 / previous;
            delta = Math.Abs(pct) < 0.05
                ? $"{periodLabel} 持平"
                : string.Create(CultureInfo.InvariantCulture, $"{periodLabel} {(pct >= 0 ? "+" : "")}{pct:0.0}%");
        }

        return new OverviewKpiDto("req", "请求量", value, null, delta, null, series);
    }

    public static OverviewKpiDto ComputeSuccessRateKpi(
        long currentTotal,
        long currentSucceeded,
        long prevTotal,
        long prevSucceeded,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        if (currentTotal <= 0)
        {
            return new OverviewKpiDto("succ", "成功率", "—", null, "暂无请求", null, series);
        }

        var rate = Math.Round(currentSucceeded * 100m / currentTotal, 1, MidpointRounding.AwayFromZero);
        var value = rate.ToString("0.0", CultureInfo.InvariantCulture);
        string delta;
        string? tone;

        if (prevTotal <= 0)
        {
            delta = $"{periodLabel} 无基线";
            tone = rate < 95m ? "err" : rate < 98.5m ? "warn" : null;
        }
        else
        {
            var prevRate = Math.Round(prevSucceeded * 100m / prevTotal, 1, MidpointRounding.AwayFromZero);
            var diff = rate - prevRate;
            delta = Math.Abs(diff) < 0.05m
                ? $"{periodLabel} 持平"
                : string.Create(CultureInfo.InvariantCulture, $"{periodLabel} {(diff >= 0 ? "+" : "")}{diff:0.0}%");

            if (rate < 95m || (rate < 99.5m && diff <= -0.5m))
                tone = "err";
            else if (rate < 98.5m)
                tone = "warn";
            else
                tone = null;
        }

        return new OverviewKpiDto("succ", "成功率", value, "%", delta, tone, series);
    }

    public static OverviewKpiDto ComputeP95Kpi(
        long? currentP95Ms,
        long? prevP95Ms,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        if (currentP95Ms is null)
        {
            return new OverviewKpiDto("p95", "P95 耗时", "—", null, "暂无耗时样本", null, series);
        }

        string value;
        string unit;
        if (currentP95Ms.Value >= 1000)
        {
            value = (currentP95Ms.Value / 1000m).ToString("0.00", CultureInfo.InvariantCulture);
            unit = "s";
        }
        else
        {
            value = currentP95Ms.Value.ToString(CultureInfo.InvariantCulture);
            unit = "ms";
        }

        string delta;
        string? tone = null;
        if (prevP95Ms is null)
        {
            delta = $"{periodLabel} 无基线";
        }
        else
        {
            var diffMs = currentP95Ms.Value - prevP95Ms.Value;
            if (Math.Abs(diffMs) < 20)
            {
                delta = $"{periodLabel} 持平";
            }
            else if (Math.Abs(diffMs) >= 100)
            {
                var diffSec = diffMs / 1000m;
                delta = string.Create(CultureInfo.InvariantCulture, $"{periodLabel} {(diffSec >= 0 ? "+" : "")}{diffSec:0.0} s");
            }
            else
            {
                delta = string.Create(CultureInfo.InvariantCulture, $"{periodLabel} {(diffMs >= 0 ? "+" : "")}{diffMs} ms");
            }

            if (prevP95Ms.Value > 0 && diffMs >= 500 && diffMs * 100.0 / prevP95Ms.Value >= 20.0)
            {
                tone = currentP95Ms.Value >= 15_000 ? "err" : "warn";
            }
        }

        return new OverviewKpiDto("p95", "P95 耗时", value, unit, delta, tone, series);
    }

    public static OverviewKpiDto ComputeIdentityKpi(
        int currentIdentities,
        int currentCallers,
        int prevIdentities,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        var value = currentIdentities.ToString("#,##0", CultureInfo.InvariantCulture);
        string delta;
        if (prevIdentities > 0 && prevIdentities != currentIdentities)
        {
            var diff = currentIdentities - prevIdentities;
            delta = string.Create(CultureInfo.InvariantCulture, $"{currentCallers} 个调用方 · {periodLabel} {(diff >= 0 ? "+" : "")}{diff}");
        }
        else
        {
            delta = $"{currentCallers} 个调用方";
        }

        return new OverviewKpiDto("ids", "活跃调用身份", value, null, delta, null, series);
    }

    public static OverviewKpiDto ComputeTokenKpi(
        long currentTokens,
        long prevTokens,
        decimal cacheSavingsUsd,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        string value;
        string? unit;
        if (currentTokens >= 1_000_000_000)
        {
            value = (currentTokens / 1_000_000_000m).ToString("0.0", CultureInfo.InvariantCulture);
            unit = "B";
        }
        else if (currentTokens >= 1_000_000)
        {
            value = (currentTokens / 1_000_000m).ToString("0.0", CultureInfo.InvariantCulture);
            unit = "M";
        }
        else if (currentTokens >= 1_000)
        {
            value = (currentTokens / 1_000m).ToString("0.0", CultureInfo.InvariantCulture);
            unit = "k";
        }
        else
        {
            value = currentTokens.ToString(CultureInfo.InvariantCulture);
            unit = null;
        }

        string delta;
        if (cacheSavingsUsd >= 0.01m)
        {
            var formattedSavings = cacheSavingsUsd >= 10m
                ? cacheSavingsUsd.ToString("#,##0", CultureInfo.InvariantCulture)
                : cacheSavingsUsd.ToString("0.00", CultureInfo.InvariantCulture);
            delta = $"缓存节省 ${formattedSavings}";
        }
        else if (currentTokens == 0 && prevTokens == 0)
        {
            delta = "暂无 Token 用量";
        }
        else if (prevTokens <= 0)
        {
            delta = $"{periodLabel} 新增";
        }
        else
        {
            var pct = (currentTokens - prevTokens) * 100.0 / prevTokens;
            delta = Math.Abs(pct) < 0.05
                ? $"{periodLabel} 持平"
                : string.Create(CultureInfo.InvariantCulture, $"{periodLabel} {(pct >= 0 ? "+" : "")}{pct:0.0}%");
        }

        return new OverviewKpiDto("tok", "Token", value, unit, delta, null, series);
    }

    public static OverviewKpiDto ComputeCostKpi(
        long totalRequests,
        long pricedRequests,
        decimal currentUsd,
        long prevPricedRequests,
        decimal prevUsd,
        string periodLabel,
        IReadOnlyList<double> series)
    {
        if (totalRequests <= 0)
        {
            return new OverviewKpiDto("cost", "估算费用", "$0.00", null, "暂无请求", null, series);
        }

        if (pricedRequests <= 0)
        {
            return new OverviewKpiDto("cost", "估算费用", "未知", null, "0% 调用可计价", "warn", series);
        }

        var value = currentUsd >= 0.01m || currentUsd == 0m
            ? $"${currentUsd.ToString("#,##0.00", CultureInfo.InvariantCulture)}"
            : $"${currentUsd.ToString("0.0000", CultureInfo.InvariantCulture)}";

        var coveragePct = (int)Math.Round(pricedRequests * 100m / totalRequests, MidpointRounding.AwayFromZero);
        string delta;
        string? tone;
        if (coveragePct < 80)
        {
            delta = $"仅 {coveragePct}% 调用可计价";
            tone = "warn";
        }
        else if (coveragePct < 100)
        {
            delta = $"{coveragePct}% 调用可计价";
            tone = "warn";
        }
        else if (prevPricedRequests > 0 && prevUsd > 0m)
        {
            var pct = (double)((currentUsd - prevUsd) * 100m / prevUsd);
            delta = Math.Abs(pct) < 0.05
                ? $"100% 可计价 · {periodLabel} 持平"
                : string.Create(CultureInfo.InvariantCulture, $"100% 可计价 · {periodLabel} {(pct >= 0 ? "+" : "")}{pct:0.0}%");
            tone = null;
        }
        else
        {
            delta = "100% 调用可计价";
            tone = null;
        }

        return new OverviewKpiDto("cost", "估算费用", value, null, delta, tone, series);
    }

    /// <summary>
    /// 用人话描述最近请求结果，绝不拼接未脱敏的上游原始响应文本。
    /// </summary>
    public static string FormatResultPhrase(string? status, int? statusCode, bool isFallback = false)
    {
        var normalized = status?.Trim().ToLowerInvariant();
        if (normalized == "succeeded")
        {
            var codeText = (statusCode is >= 200 and < 400 ? statusCode.Value : 200).ToString(CultureInfo.InvariantCulture);
            return isFallback ? $"{codeText} 切换线路" : codeText;
        }

        if (normalized == "running") return "进行中";
        if (normalized == "cancelled") return "已取消";

        return statusCode switch
        {
            400 => "400 参数拒绝",
            401 => "401 鉴权失败",
            402 => "402 额度不足",
            403 => "403 上游拒绝",
            404 => "404 型号不存在",
            408 or 504 => $"{statusCode} 请求超时",
            429 => "429 触发限流",
            >= 500 => $"{statusCode} 上游异常",
            >= 400 => $"{statusCode} 请求失败",
            _ => "调用失败",
        };
    }

    public static string FormatDurationMs(long? durationMs)
    {
        if (durationMs is null or < 0) return "—";
        return durationMs.Value >= 1000
            ? string.Create(CultureInfo.InvariantCulture, $"{durationMs.Value / 1000m:0.00} s")
            : string.Create(CultureInfo.InvariantCulture, $"{durationMs.Value} ms");
    }

    public static string FormatRecentCost(bool ok, string costStatus, decimal? usdAmount)
    {
        if (!ok && costStatus == CostStatusNoUsage)
            return "—";

        if (costStatus == CostStatusPriced && usdAmount is not null)
        {
            return usdAmount.Value >= 0.001m || usdAmount.Value == 0m
                ? string.Create(CultureInfo.InvariantCulture, $"${usdAmount.Value:0.000}")
                : string.Create(CultureInfo.InvariantCulture, $"${usdAmount.Value:0.0000}");
        }

        return costStatus == CostStatusNoUsage ? "$0.000" : "未知";
    }

    public static string FormatRelativeWhen(DateTime? eventUtc, DateTime nowUtc)
    {
        if (eventUtc is null) return "近期";
        var diff = nowUtc - eventUtc.Value;
        if (diff < TimeSpan.FromMinutes(1)) return "刚刚";
        if (diff < TimeSpan.FromHours(1)) return $"{Math.Max(1, (int)Math.Floor(diff.TotalMinutes))} 分钟前";
        if (diff < TimeSpan.FromHours(24)) return $"{Math.Max(1, (int)Math.Floor(diff.TotalHours))} 小时前";
        var local = eventUtc.Value.ToUniversalTime() + ChinaOffset;
        return local.ToString("MM/dd HH:mm", CultureInfo.InvariantCulture);
    }

    public static string FormatRecentTime(DateTime? startedAtUtc, string range)
    {
        if (startedAtUtc is null) return "—";
        var local = startedAtUtc.Value.ToUniversalTime() + ChinaOffset;
        return range == "24h"
            ? local.ToString("HH:mm:ss", CultureInfo.InvariantCulture)
            : local.ToString("MM/dd HH:mm", CultureInfo.InvariantCulture);
    }

    public static List<string> BuildAxisLabels(string range, DateTime fromUtc, DateTime toUtc)
    {
        var totalTicks = Math.Max(1L, (toUtc - fromUtc).Ticks);
        var points = new[] { 0.0, 0.25, 0.5, 0.75 };
        var labels = new List<string>(5);
        foreach (var p in points)
        {
            var instant = fromUtc.AddTicks((long)Math.Round(totalTicks * p)) + ChinaOffset;
            labels.Add(range == "24h"
                ? instant.ToString("HH:mm", CultureInfo.InvariantCulture)
                : instant.ToString("MM/dd", CultureInfo.InvariantCulture));
        }

        labels.Add("现在");
        return labels;
    }

    /// <summary>
    /// 与 Program.cs ResolveLogCostStatus 完全同源的计价状态判定。
    /// </summary>
    public static string ClassifyLogCostStatus(
        string? storedCostStatus,
        int inputTokens,
        int outputTokens,
        decimal? inputPricePerMillion,
        decimal? outputPricePerMillion,
        decimal? estimatedCost,
        string? estimatedCostCurrency)
    {
        var normalized = storedCostStatus?.Trim().ToLowerInvariant();
        if (normalized is CostStatusPriced or CostStatusUnpriced or CostStatusStaleCurrency or CostStatusNoUsage)
        {
            return normalized;
        }

        if (inputTokens <= 0 && outputTokens <= 0 && estimatedCost is null)
        {
            return CostStatusNoUsage;
        }

        var complete = (inputTokens <= 0 || inputPricePerMillion is not null)
            && (outputTokens <= 0 || outputPricePerMillion is not null);
        if (!complete || estimatedCost is null)
        {
            return CostStatusUnpriced;
        }

        var currency = estimatedCostCurrency?.Trim().ToUpperInvariant();
        return string.Equals(currency, BillingCurrency, StringComparison.Ordinal)
            ? CostStatusPriced
            : CostStatusStaleCurrency;
    }
}
