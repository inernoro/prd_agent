using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.GatewayTransport;
using PrdAgent.LlmGw.Models;

namespace PrdAgent.LlmGw.Auth;

public enum PreviewSourceCheckOutcome
{
    Active,
    Rejected,
    Unavailable,
}

public static class MapSsoTicketStore
{
    public const string Purpose = "map-console-login";
    public const string Audience = "llmgw-console";

    public static bool CanCompleteFirstLogin(LlmGwUser user, string subject, string tenantId) =>
        user.PendingMapTenantId == tenantId && user.IdentityProvider == "map" && user.ExternalSubjectId == subject
        && user.SecurityVersion == 1 && user.IsActive && !user.MustChangePassword && user.TenantIds.Contains(tenantId);

    public static string HashCode(string code) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(code))).ToLowerInvariant();

    public static async Task<BsonDocument?> TryClaimAsync(
        IMongoCollection<BsonDocument> tickets,
        string code,
        DateTime now,
        CancellationToken cancellationToken = default,
        string? preview = null)
    {
        var f = Builders<BsonDocument>.Filter;
        var purpose = f.Eq("Purpose", Purpose) & f.Exists(MapPreviewGrant.SessionField, false);
        if (preview is not null)
        {
            purpose |= f.Eq("Purpose", MapPreviewGrant.Purpose) & f.Eq(MapPreviewGrant.PreviewField, preview)
                & f.Eq("MapIsRoot", false) & f.Gt(MapPreviewGrant.ExpiryField, now);
        }
        return await tickets.FindOneAndUpdateAsync(
            Builders<BsonDocument>.Filter.And(
                Builders<BsonDocument>.Filter.Eq("CodeHash", HashCode(code)),
                purpose,
                Builders<BsonDocument>.Filter.Eq("Audience", Audience),
                Builders<BsonDocument>.Filter.Eq("MapRole", "ADMIN"),
                Builders<BsonDocument>.Filter.Eq("State", "issued"),
                Builders<BsonDocument>.Filter.Gt("ExpiresAt", now)),
            Builders<BsonDocument>.Update
                .Set("State", "claimed")
                .Set("ConsumedAt", now),
            new FindOneAndUpdateOptions<BsonDocument, BsonDocument> { ReturnDocument = ReturnDocument.After },
            cancellationToken);
    }

    public static bool TryReadGrant(BsonDocument ticket, string? preview, DateTime now, out MapPreviewGrant? grant)
    {
        grant = null;
        if (ticket.GetValue("Purpose", BsonNull.Value) is not BsonString purpose) return false;
        if (purpose.Value == Purpose)
            return !ticket.Contains(MapPreviewGrant.SessionField);
        if (preview is null || purpose.Value != MapPreviewGrant.Purpose
            || ticket.GetValue(MapPreviewGrant.PreviewField, BsonNull.Value) is not BsonString source || source.Value != preview
            || ticket.GetValue("MapIsRoot", BsonNull.Value) != BsonBoolean.False
            || ticket.GetValue("_id", BsonNull.Value) is not BsonString reference
            || !Guid.TryParseExact(reference.Value, "N", out _)
            || ticket.GetValue(MapPreviewGrant.SessionField, BsonNull.Value) is not BsonString id
            || !Guid.TryParseExact(id.Value, "N", out _)
            || ticket.GetValue(MapPreviewGrant.ExpiryField, BsonNull.Value) is not BsonDateTime expiry
            || expiry.ToUniversalTime() <= now) return false;
        grant = new MapPreviewGrant(id.Value, preview, expiry.ToUniversalTime()) { TicketId = reference.Value };
        return true;
    }

    private static readonly HttpClient Source = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false, UseCookies = false, PooledConnectionLifetime = TimeSpan.FromMinutes(2),
    }) { Timeout = TimeSpan.FromSeconds(8) };

    private static readonly ConcurrentDictionary<string, Lazy<Task<PreviewSourceCheckOutcome>>> InFlightChecks =
        new(StringComparer.Ordinal);

    public static async Task<bool> IsSourceActiveAsync(IMongoCollection<BsonDocument> tickets, string preview,
        Uri target, string reference, DateTime now, CancellationToken ct, Func<BsonDocument, Task> audit)
    {
        var f = Builders<BsonDocument>.Filter;
        var row = await tickets.Find(f.Eq("_id", reference) & f.Eq("Purpose", MapPreviewGrant.Purpose)
            & f.Eq(MapPreviewGrant.PreviewField, preview) & f.Eq("State", "consumed")
            & f.Gt(MapPreviewGrant.ExpiryField, now) & f.Gt("ExpiresAt", now))
            .Project(Builders<BsonDocument>.Projection.Include(MapPreviewGrant.CheckField)).FirstOrDefaultAsync(ct);
        return row is not null && await CheckSourceAsync(row, target, ct, audit);
    }

    /// <summary>
    /// 在线核验预览源站会话状态：
    /// 1. 严格 fail-closed：只有明确返回 204 才算 Active；
    /// 2. 区分明确吊销/过期（401/403 或票据失效 → Rejected → 401 清会话）与上游瞬时不可用（5xx/429/网络抖动/超时 → 重试 1 次仍失败 → Unavailable → 503 不误清会话）；
    /// 3. 同一票据并发请求共享在途核验（核验结束即移出字典，不做过期缓存），避免单页 10 个并发接口同时击穿源站与 OIDC UserInfo。
    /// </summary>
    public static async Task<PreviewSourceCheckOutcome> VerifySourceStateAsync(
        IMongoCollection<BsonDocument> tickets,
        string preview,
        Uri target,
        string reference,
        DateTime now,
        CancellationToken ct,
        Func<BsonDocument, Task> audit,
        HttpClient? client = null)
    {
        BsonDocument? row;
        try
        {
            var f = Builders<BsonDocument>.Filter;
            row = await tickets.Find(f.Eq("_id", reference) & f.Eq("Purpose", MapPreviewGrant.Purpose)
                & f.Eq(MapPreviewGrant.PreviewField, preview) & f.Eq("State", "consumed")
                & f.Gt(MapPreviewGrant.ExpiryField, now) & f.Gt("ExpiresAt", now))
                .Project(Builders<BsonDocument>.Projection.Include(MapPreviewGrant.CheckField))
                .FirstOrDefaultAsync(ct);
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException)
        {
            return PreviewSourceCheckOutcome.Unavailable;
        }
        if (row is null) return PreviewSourceCheckOutcome.Rejected;

        if (client is not null)
        {
            return await ProbeSourceWithRetryAsync(row, target, ct, audit, client);
        }

        var key = $"{preview}|{reference}";
        var shared = InFlightChecks.GetOrAdd(key, _ =>
        {
            Lazy<Task<PreviewSourceCheckOutcome>>? local = null;
            local = new Lazy<Task<PreviewSourceCheckOutcome>>(
                () => RunSharedProbeAsync(key, local!, row, target, audit),
                LazyThreadSafetyMode.ExecutionAndPublication);
            return local;
        });
        return await shared.Value.WaitAsync(ct);
    }

    private static async Task<PreviewSourceCheckOutcome> RunSharedProbeAsync(
        string key,
        Lazy<Task<PreviewSourceCheckOutcome>> entry,
        BsonDocument ticket,
        Uri target,
        Func<BsonDocument, Task> audit)
    {
        // 单次探测上限 8s，重试间隔 200ms，外层留足两次完整探测加余量（18s），避免首次慢超时挤占第二次重试预算
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(18));
        try
        {
            return await ProbeSourceWithRetryAsync(ticket, target, cts.Token, audit, client: null);
        }
        catch (OperationCanceledException)
        {
            return PreviewSourceCheckOutcome.Unavailable;
        }
        finally
        {
            ((ICollection<KeyValuePair<string, Lazy<Task<PreviewSourceCheckOutcome>>>>)InFlightChecks)
                .Remove(new KeyValuePair<string, Lazy<Task<PreviewSourceCheckOutcome>>>(key, entry));
        }
    }

    public static async Task<PreviewSourceCheckOutcome> ProbeSourceWithRetryAsync(
        BsonDocument ticket,
        Uri target,
        CancellationToken ct,
        Func<BsonDocument, Task> audit,
        HttpClient? client = null)
    {
        var first = await ProbeSourceOnceAsync(ticket, target, attempt: 1, ct, audit, client);
        if (first != PreviewSourceCheckOutcome.Unavailable || ct.IsCancellationRequested)
        {
            return first;
        }
        await Task.Delay(TimeSpan.FromMilliseconds(200), ct);
        return await ProbeSourceOnceAsync(ticket, target, attempt: 2, ct, audit, client);
    }

    public static async Task<bool> CheckSourceAsync(BsonDocument ticket, Uri target, CancellationToken ct,
        Func<BsonDocument, Task> audit, HttpClient? client = null)
        => await ProbeSourceOnceAsync(ticket, target, attempt: 1, ct, audit, client) == PreviewSourceCheckOutcome.Active;

    // The target comes only from this deployment's CDS_PREVIEW_URL. Neither the
    // ticket nor an inbound request can supply the host, and we never follow redirects.
    private static async Task<PreviewSourceCheckOutcome> ProbeSourceOnceAsync(
        BsonDocument ticket,
        Uri target,
        int attempt,
        CancellationToken ct,
        Func<BsonDocument, Task> audit,
        HttpClient? client = null)
    {
        if (target.Scheme != Uri.UriSchemeHttps || target.UserInfo.Length != 0
            || ticket.GetValue(MapPreviewGrant.CheckField, BsonNull.Value) is not BsonString proof
            || proof.Value.Length is 0 or > 4000) return PreviewSourceCheckOutcome.Rejected;
        var url = new Uri(target, MapPreviewGrant.CheckPath);
        var start = System.Diagnostics.Stopwatch.GetTimestamp();
        var evidence = new BsonDocument
        {
            { "StartedAt", DateTime.UtcNow }, { "Method", "POST" }, { "Target", url.AbsoluteUri },
            { "Attempt", attempt }, { "Received", false }, { "Outcome", "transport-error" },
        };
        var outcome = PreviewSourceCheckOutcome.Unavailable;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = JsonContent.Create(proof.Value) };
            using var result = await (client ?? Source).SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            outcome = result.StatusCode switch
            {
                HttpStatusCode.NoContent => PreviewSourceCheckOutcome.Active,
                HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => PreviewSourceCheckOutcome.Rejected,
                _ => PreviewSourceCheckOutcome.Unavailable,
            };
            evidence["Received"] = true;
            evidence["Status"] = (int)result.StatusCode;
            evidence["Outcome"] = result.StatusCode switch
            {
                HttpStatusCode.NoContent => "active",
                HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => "rejected",
                _ => "unexpected-response",
            };
            // The MAP contract has no body. Never retain proxy pages, arbitrary
            // headers, a reflected proof, or exception text from the transport.
            evidence["Body"] = result.StatusCode == HttpStatusCode.NoContent ? "empty" : "omitted-auth-response";
            evidence["BytesDeclared"] = result.Content.Headers.ContentLength ?? -1L;
            evidence["Format"] = result.Content.Headers.ContentType?.MediaType switch
            {
                "application/json" or "application/problem+json" => "json",
                "text/html" => "html", null => "none", _ => "other",
            };
            if (result.Headers.TryGetValues("X-Request-Id", out var ids) && Guid.TryParse(ids.FirstOrDefault(), out var id))
                evidence["UpstreamRequestId"] = id.ToString("N");
        }
        catch (HttpRequestException ex) { evidence["FailureStage"] = ex.HttpRequestError.ToString(); }
        catch (OperationCanceledException)
        {
            evidence["Outcome"] = ct.IsCancellationRequested ? "caller-cancelled" : "timeout";
        }
        finally
        {
            evidence["FinishedAt"] = DateTime.UtcNow;
            evidence["DurationMs"] = (long)System.Diagnostics.Stopwatch.GetElapsedTime(start).TotalMilliseconds;
            // Persist the observation independently. A storage failure must
            // neither grant access nor change a successful MAP response.
            try { await audit(evidence); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[LlmGw] preview audit unavailable ({ex.GetType().Name}) {evidence.ToJson()}");
            }
        }
        ct.ThrowIfCancellationRequested();
        return outcome;
    }
}
