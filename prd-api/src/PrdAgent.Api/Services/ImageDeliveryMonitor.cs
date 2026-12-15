using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>
/// 预览项目的交付自检。只观察已结束的任务，不读取图片、提示词或原始报错，不触发新的生成。
/// 线路切换由网关完成，任务完成只能证明业务结果。
/// </summary>
internal sealed class ImageDeliveryMonitor
{
    private const int Limit = 2000;
    private readonly string _scope;
    private readonly long? _expiresAt;
    private readonly byte[] _key;
    private readonly byte[] _fingerprint;
    private sealed record Target(string Caller, string Id, string Name);
    private static readonly Target[] Targets =
    [
        new(AppCallerRegistry.VisualAgent.Image.Text2Img, "visual-image.text2img", "文生图"),
        new(AppCallerRegistry.LiteraryAgent.Illustration.Text2Img, "literary-image.text2img", "文章配图")
    ];

    private ImageDeliveryMonitor(string scope, string key, long? expiresAt)
    {
        _scope = scope;
        _expiresAt = expiresAt;
        _key = Encoding.UTF8.GetBytes(key);
        _fingerprint = SHA256.HashData(_key);
    }

    internal static ImageDeliveryMonitor? Create(string? branchScope, string? scope, string? key, string? until = null)
    {
        if (string.IsNullOrWhiteSpace(branchScope) || !branchScope.Contains("::") || string.IsNullOrWhiteSpace(scope)
            || !scope.StartsWith(branchScope + "::revision::", StringComparison.Ordinal)
            || scope.Length == branchScope.Length + "::revision::".Length
            || string.IsNullOrWhiteSpace(key) || key.Length is < 32 or > 256
            || key.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('.' or '_' or '~' or '-'))) return null;
        // 临时联测使用绝对时刻。进程在运行中或重新启动都不能延长这次授权。
        long? expiry = null;
        if (until is not null)
        {
            if (!long.TryParse(until, NumberStyles.None, CultureInfo.InvariantCulture, out var epoch)
                || epoch <= 0 || epoch > DateTimeOffset.MaxValue.ToUnixTimeMilliseconds()) return null;
            expiry = epoch;
        }
        return new ImageDeliveryMonitor(scope, key, expiry);
    }

    internal void Map(IEndpointRouteBuilder app)
    {
        app.MapGet("/api/healthz/delivery", async (HttpContext context, CancellationToken ct) =>
        {
            context.Response.Headers.CacheControl = "private, no-store";
            if (!Authorized(context.Request.Headers.Authorization.ToString())) return Results.Unauthorized();
            var db = context.RequestServices.GetRequiredService<MongoDbContext>();
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(4));
            try
            {
                var payload = await ReadAsync(db.ImageGenRuns, DateTimeOffset.UtcNow, deadline.Token);
                if (Expired(DateTimeOffset.UtcNow)) return Results.Unauthorized();
                return payload is null ? Results.StatusCode(503) : Results.Json(payload, contentType: "application/health+json");
            }
            catch (Exception e) when (e is MongoException or TimeoutException or OperationCanceledException)
            {
                return Results.StatusCode(503);
            }
        });
    }

    private bool Expired(DateTimeOffset at) => _expiresAt is long until && at.ToUnixTimeMilliseconds() >= until;

    internal bool Authorized(string header, DateTimeOffset? at = null) =>
        !Expired(at ?? DateTimeOffset.UtcNow) && header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) &&
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(header[7..])), _fingerprint);

    // 域分离，只让同一部署的同类记录可关联。不会暴露任务号、账号或部署名。
    private string Alias(string domain, string id) => Convert.ToHexString(
        HMACSHA256.HashData(_key, Encoding.UTF8.GetBytes($"{_scope}\n{domain}\n{id}")))[..32];

    internal sealed record Terminal(string Id, string Owner, string Caller, DateTime EndedAt,
        ImageGenRunStatus Status, string? ErrorCode, int Total, int Done, int Failed);

    internal async Task<object?> ReadAsync(IMongoCollection<ImageGenRun> runs, DateTimeOffset now, CancellationToken ct)
    {
        // 为事务落库留两秒。窗口过载时整轮报中断，截断的几笔不能证明连续性。
        var through = now.AddSeconds(-2).ToUnixTimeMilliseconds();
        var until = DateTimeOffset.FromUnixTimeMilliseconds(through).UtcDateTime;
        var from = until.AddMinutes(-5);
        var callers = Targets.Select(t => t.Caller).ToArray();
        var filter = Builders<ImageGenRun>.Filter;
        var query = filter.Eq(r => r.DeploymentSlug, _scope)
            & filter.In(r => r.AppCallerCode, callers)
            & filter.In(r => r.Status, new[] { ImageGenRunStatus.Completed, ImageGenRunStatus.Failed })
            & filter.Gt(r => r.EndedAt, from) & filter.Lte(r => r.EndedAt, until);
        var rows = await runs.Find(query, new FindOptions { MaxTime = TimeSpan.FromSeconds(3) })
            .Limit(Limit + 1)
            .Project(r => new Terminal(r.Id, r.OwnerAdminId, r.AppCallerCode!, r.EndedAt!.Value,
                r.Status, r.ErrorCode, r.Total, r.Done, r.Failed)).ToListAsync(ct);
        return Describe(rows, through);
    }

    internal object? Describe(IReadOnlyList<Terminal> rows, long through)
    {
        if (rows.Count > Limit || rows.Any(r => r.Status == ImageGenRunStatus.Completed &&
            (r.Total <= 0 || r.Done < r.Total || r.Failed != 0))) return null;
        var checks = new Dictionary<string, object[]>();
        foreach (var target in Targets)
        {
            var results = rows.Where(r => r.Caller == target.Caller)
                .OrderBy(r => r.EndedAt).ThenBy(r => r.Id, StringComparer.Ordinal)
                .Select(ToResult).ToArray();
            var failures = results.Count(r => r["outcome"].Equals("failed"));
            checks[target.Id] =
            [
                new Dictionary<string, object>
                {
                    ["componentId"] = target.Id,
                    ["observedValue"] = failures,
                    ["status"] = results.Length == 0 ? "warn" : failures > 0 ? "fail" : "pass",
                    ["cds:monitor"] = new {
                        name = target.Name, op = "eq", value = 0, publicVisible = false, environment = "staging",
                        intervalSeconds = 60, observeMode = "passive", sampleComponentId = target.Id + ".count",
                        guidance = new {
                            target = $"检查{target.Name}任务是否生成了所有计划图片",
                            issue = $"{target.Name}任务没有全部完成",
                            impact = "部分任务未生成全部图片，已生成的图片可能仍可使用。",
                            action = "在任务记录里核对缺失的图片，只补做未完成的部分。"
                        }
                    },
                    ["finalWindow"] = new { through, stream = Alias("stream", target.Id), results }
                }
            ];
            checks[target.Id + ".count"] = [new { componentId = target.Id + ".count", observedValue = results.Length }];
        }
        return new { checks };
    }

    private Dictionary<string, object> ToResult(Terminal row)
    {
        var failed = row.Status == ImageGenRunStatus.Failed;
        var result = new Dictionary<string, object>
        {
            ["id"] = Alias("request", row.Id), ["final"] = true, ["route"] = "business",
            ["at"] = new DateTimeOffset(row.EndedAt.ToUniversalTime()).ToUnixTimeMilliseconds() / 1000d,
            ["outcome"] = failed ? "failed" : "delivered"
        };
        if (!string.IsNullOrWhiteSpace(row.Owner)) result["userKey"] = Alias("person", row.Owner);
        if (!failed) return result;
        // 只信业务明确写入的分类。RATE_LIMITED 也可能是单次张数超限。
        switch (row.ErrorCode)
        {
            case GatewayBillingFailure.InsufficientBalance: result["block"] = "billing"; break;
            case GatewayBillingFailure.AccountOverdue: result["block"] = "overdue"; break;
            case GatewayBillingFailure.PaymentRequired: result["block"] = "payment"; break;
            case GatewayBillingFailure.QuotaExceeded:
            case ErrorCodes.QUOTA_EXCEEDED: result["block"] = "quota"; break;
            case ErrorCodes.IMAGE_GEN_TIMEOUT: result["reason"] = "generation_timeout"; break;
            case ErrorCodes.IMAGE_GEN_UNAVAILABLE: result["reason"] = "generation_unavailable"; break;
            case ErrorCodes.RATE_LIMITED: result["reason"] = "request_limit"; break;
            case ErrorCodes.INVALID_FORMAT: result["reason"] = "invalid_input"; break;
        }
        return result;
    }
}
