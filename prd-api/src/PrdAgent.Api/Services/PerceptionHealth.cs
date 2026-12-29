using PrdAgent.Api.Middleware;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Services;

/// <summary>
/// 仅在带版本的 CDS 分支提供只读、固定字段的监测摘要。不可读日志原文、指定 URL、
/// 选用户或触发生成。逐次完成的业务记录仍走有身份校验的采集接口。
/// </summary>
internal sealed class PerceptionHealth
{
    private readonly SemaphoreSlim _gate = new(1);
    private readonly TimeProvider _clock;
    private readonly string _revision;
    private FocusSample? _last;
    private readonly SemaphoreSlim _history = new(1);
    private (LiteraryModelRoute Route, DateTimeOffset CheckedAt, DateTimeOffset? QuotaAt)? _diagnosis;

    private PerceptionHealth(string revision, TimeProvider clock)
    {
        _revision = revision;
        _clock = clock;
        Recovery = new LiteraryRecovery(clock);
    }

    internal static PerceptionHealth? Create(string? branch, string? scope, string? actualCommit, TimeProvider? clock = null)
    {
        if (string.IsNullOrWhiteSpace(branch) || !branch.Contains("::")
            || actualCommit is not { Length: 40 } || !actualCommit.All(char.IsAsciiHexDigit)
            || !string.Equals(scope, $"{branch}::revision::{actualCommit}", StringComparison.OrdinalIgnoreCase))
            return null;
        return new PerceptionHealth(actualCommit, clock ?? TimeProvider.System);
    }

    internal LiteraryRecovery Recovery { get; }
    internal sealed record FocusSample(string Revision, DateTimeOffset CheckedAt, int Failures,
        LiteraryChatAvailability? LiteraryChat, LiteraryRecovery.Receipt? Recovery,
        DateTimeOffset? LastQuotaAt = null);

    // 共享复查结果并拒绝并发排队。重复读到同一时间戳不构成第二次观测。
    internal async Task<FocusSample?> ReadAsync(
        Func<CancellationToken, Task<ModelCatalogContractProbeResult>> read, CancellationToken ct)
    {
        if (!await _gate.WaitAsync(0, ct)) return null;
        try
        {
            if (_last is not null && _clock.GetUtcNow() - _last.CheckedAt < TimeSpan.FromSeconds(12))
                return _last;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(6));
            var result = await read(timeout.Token);
            timeout.Token.ThrowIfCancellationRequested();
            var proof = Recovery.Observe(result);
            _last = new FocusSample(_revision, _clock.GetUtcNow(), result.FailureCount, result.LiteraryChat, proof);
            return _last;
        }
        finally { _gate.Release(); }
    }

    private async Task<FocusSample> DiagnoseAsync(FocusSample sample, HttpContext context, CancellationToken ct)
    {
        var route = Recovery.Candidate(sample.Recovery);
        if (route == null || !await _history.WaitAsync(0, ct)) return sample;
        try
        {
            if (_diagnosis is not { } last || last.Route != route
                || sample.CheckedAt - last.CheckedAt >= TimeSpan.FromMinutes(1)
                || sample.Recovery?.CompletedAt > last.CheckedAt)
            {
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
                deadline.CancelAfter(TimeSpan.FromSeconds(2));
                var db = context.RequestServices.GetRequiredService<MongoDbContext>();
                var config = context.RequestServices.GetRequiredService<IConfiguration>();
                var tenant = config["LlmGateway:InternalTenantId"]?.Trim() is { Length: > 0 } configured
                    ? configured : GatewayTenantDefaults.InternalTenantId;
                var at = await LiteraryFailureHistory.LastQuotaAsync(db.LlmRequestLogs, tenant, route, sample.CheckedAt, deadline.Token);
                _diagnosis = (route, sample.CheckedAt, at);
            }
            return sample with { LastQuotaAt = _diagnosis.Value.QuotaAt };
        }
        // 旁证失败不能遮蔽实时状态，也不能沿用过期的拒绝原因。
        catch (Exception e) when (!ct.IsCancellationRequested
            && e is MongoDB.Driver.MongoException or OperationCanceledException or FormatException)
        {
            context.RequestServices.GetRequiredService<ILogger<PerceptionHealth>>()
                .LogWarning("文学创作历史拒绝证据暂不可读，保留实时读数。类型 {Kind}", e.GetType().Name);
            _diagnosis = (route, sample.CheckedAt, null);
            return sample;
        }
        finally { _history.Release(); }
    }

    internal void Map(IEndpointRouteBuilder app)
    {
        var digest = Environment.GetEnvironmentVariable("MAP_PERCEPTION_READER_SHA256");
        app.MapGet("/api/healthz/perception", (HttpContext context, ApiFaultTracker faults) =>
        {
            context.Response.Headers.CacheControl = "private, no-store";
            return Results.Json(new
            {
                revision = _revision,
                checkedAt = _clock.GetUtcNow(),
                polls = faults.ReadPollLog(),
                literary = faults.ReadLiteraryLog(),
                requests = faults.RequestsWithinWindow(),
                exceptions = faults.CountWithinWindow(),
            }, contentType: "application/health+json");
        }).AllowAnonymous();

        app.MapGet("/api/healthz/perception/literary", async (
            HttpContext context, ModelCatalogContractProbe catalog, CancellationToken ct) =>
        {
            context.Response.Headers.CacheControl = "private, no-store";
            try
            {
                var authorized = LiteraryFailureHistory.Authorized(digest, context.Request.Headers.Authorization.ToString());
                if (!authorized && context.Request.Headers.ContainsKey("Authorization")) return Results.Unauthorized();
                var sample = await ReadAsync(catalog.CheckLiteraryChatAsync, ct);
                if (sample is null) return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
                // 公开接口始终返回匿名聚合。分支绑定的专用读取方才能核对故障证据。
                var visible = authorized
                    ? await DiagnoseAsync(sample, context, ct)
                    : sample with { Recovery = null, LastQuotaAt = null };
                return Results.Json(visible, contentType: "application/health+json");
            }
            catch (MongoDB.Driver.MongoException)
            {
                return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
            }
        }).AllowAnonymous();
    }
}
