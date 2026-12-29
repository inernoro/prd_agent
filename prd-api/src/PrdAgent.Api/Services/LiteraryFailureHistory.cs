using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Services;

/// <summary>只接受该测试分支单用途读凭据。历史拒绝解释上次失败，不能断言当前可用额度。</summary>
internal static class LiteraryFailureHistory
{
    internal static bool Authorized(string? digest, string header)
    {
        if (digest is not { Length: 64 } || !digest.All(char.IsAsciiHexDigit)
            || header.Length != 71 || !header.StartsWith("Bearer ", StringComparison.Ordinal)) return false;
        var token = header[7..];
        return token.All(char.IsAsciiHexDigit) && CryptographicOperations.FixedTimeEquals(
            Convert.FromHexString(digest), SHA256.HashData(Encoding.ASCII.GetBytes(token)));
    }

    internal static bool IsQuota(int? status, string? diagnostic, string? attemptCode)
    {
        if (status is not (402 or 403 or 429)) return false;
        if (GatewayBillingFailure.FromCode(attemptCode) is { } billing)
            return billing.Code == GatewayBillingFailure.QuotaExceeded;
        // 存量原生日志把结构化终态留在 AnswerText。只识别该契约的 error，不匹配正文。
        if (diagnostic is not { Length: > 0 and <= 65536 }) return false;
        try
        {
            using var parsed = JsonDocument.Parse(diagnostic);
            var root = parsed.RootElement;
            return root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("_gateway_audit", out var marker)
                && marker.ValueKind == JsonValueKind.String && marker.GetString() == "native-responses-terminal-usage"
                && root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object
                && GatewayBillingFailure.Classify(status, diagnostic)?.Code == GatewayBillingFailure.QuotaExceeded;
        }
        catch (JsonException) { return false; }
    }

    internal static async Task<DateTimeOffset?> LastQuotaAsync(IMongoCollection<LlmRequestLog> logs,
        string tenant, LiteraryModelRoute route, DateTimeOffset now, CancellationToken ct)
    {
        // 先取同租户、同逻辑池和物理线路的最后一笔，再判定。不能先筛失败，跳过后来的成功。
        var since = now.AddDays(-30).UtcDateTime;
        var end = now.UtcDateTime;
        var result = await logs.Find(x => x.TenantId == tenant && x.SourceSystem == "map"
                && x.LogicalModelPublicId == route.PublicId && x.PlatformId == route.Platform
                && x.Model == route.Model && x.StartedAt >= since && x.StartedAt <= end,
                new FindOptions { MaxTime = TimeSpan.FromMilliseconds(1200) })
            .SortByDescending(x => x.StartedAt).Limit(1)
            .Project(x => new
            {
                x.StartedAt, x.StatusCode, x.Status, x.IsFallback,
                Diagnostic = x.Status == "failed" && (x.StatusCode == 402 || x.StatusCode == 403 || x.StatusCode == 429)
                    ? x.AnswerText : null,
                // 旧记录和无需重试的成功记录允许没有尝试数组。服务端先归一为空数组。
                Attempts = (x.ProviderAttempts ?? new List<LlmProviderAttempt>())
                    .Select(a => new { a.StatusCode, a.ReachedProvider, a.BillingErrorCode, a.Model, a.PlatformId }),
            }).FirstOrDefaultAsync(ct);
        if (result == null || result.Status != "failed" || result.IsFallback == true) return null;
        var last = result.Attempts?.LastOrDefault(a => a.ReachedProvider == true);
        if (last == null || last.Model != route.Model || last.PlatformId != route.Platform
            || last.StatusCode != result.StatusCode) return null;
        return IsQuota(result.StatusCode, result.Diagnostic, last.BillingErrorCode)
            ? new DateTimeOffset(DateTime.SpecifyKind(result.StartedAt, DateTimeKind.Utc)) : null;
    }
}
