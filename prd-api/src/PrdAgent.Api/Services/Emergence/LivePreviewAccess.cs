using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.Emergence;

/// <summary>邀请仅用于限时预演。独立集合、预览作用域和访客身份都不能用来打开原树或登录 MAP。</summary>
public static class LivePreviewAccess
{
    private const string CookieName = "__Host-MapLiveGuest";
    private static FilterDefinitionBuilder<EmergenceLiveRoom> F => Builders<EmergenceLiveRoom>.Filter;
    public static string? Scope => PreviewScope(DeploymentScope.Current, Environment.GetEnvironmentVariable("VITE_GIT_BRANCH"));
    internal static string? PreviewScope(string? deployment, string? branch)
    {
        if (string.IsNullOrWhiteSpace(deployment) || string.IsNullOrWhiteSpace(branch) ||
            branch.ToLowerInvariant() is "main" or "master" or "production" or "prod" ||
            branch.StartsWith("release/", StringComparison.OrdinalIgnoreCase)) return null;
        return deployment;
    }

    public static IMongoCollection<EmergenceLiveRoom> Rooms(MongoDbContext db) =>
        db.Database.GetCollection<EmergenceLiveRoom>("emergence_live_previews");

    public static FilterDefinition<EmergenceLiveRoom> Active(string scope) =>
        F.Eq(r => r.ProjectId, scope) & F.Gt(r => r.ExpiresAt, DateTime.UtcNow) & F.Eq(r => r.Closed, false);

    internal static bool ValidId(string id) => id.Length == 33 && id[0] == 'p' && Guid.TryParseExact(id[1..], "N", out _);

    internal static bool SameSite(HttpContext http)
    {
        var request = http.Request;
        if (request.Headers["X-Live-Intent"].ToString() != "join" ||
            request.Headers["Sec-Fetch-Site"].ToString() is not ("" or "same-origin")) return false;
        var origin = request.Headers.Origin.ToString();
        if (origin.Length == 0) return HttpMethods.IsGet(request.Method);
        // CDS 在转发到 API 容器前重写 Host，并覆盖对外入口头。
        var host = request.Headers["X-CDS-Forwarded-Host"].ToString();
        if (host.Length == 0) host = request.Host.Value;
        return Uri.TryCreate(origin, UriKind.Absolute, out var uri) && uri.Scheme == "https" &&
            uri.Authority.Equals(host, StringComparison.OrdinalIgnoreCase);
    }

    internal static string? Visitor(HttpContext http, string id, bool issue = false)
    {
        if (!SameSite(http)) return null;
        if (!http.Request.Cookies.TryGetValue(CookieName, out var value) || value.Length != 64)
        {
            if (!issue) return null;
            value = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            http.Response.Cookies.Append(CookieName, value, new CookieOptions
            {
                HttpOnly = true, Secure = true, Path = "/", SameSite = SameSiteMode.Lax, MaxAge = TimeSpan.FromDays(7)
            });
        }
        return "live-guest-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id + "/" + value)))[..32];
    }

    public static Task<bool> IsActiveAsync(MongoDbContext db, string roomId, CancellationToken ct) =>
        Scope is { } scope && ValidId(roomId)
            ? Rooms(db).Find(Active(scope) & F.Eq(r => r.Id, roomId)).AnyAsync(ct)
            : Task.FromResult(false);

    public static async Task<string?> AllowSpeechAsync(MongoDbContext db, string roomId, HttpContext http, CancellationToken ct)
    {
        if (Scope is not { } scope || !ValidId(roomId) || Visitor(http, roomId) is not { } guest) return null;
        var filter = Active(scope) & F.Eq(r => r.Id, roomId) & F.Ne(r => r.Audience, true) & F.Lt(r => r.Dictations, 90);
        var update = Builders<EmergenceLiveRoom>.Update.Inc(r => r.Dictations, 1).Inc(r => r.Version, 1L);
        var result = await Rooms(db).UpdateOneAsync(filter, update, cancellationToken: ct);
        return result.MatchedCount == 1 ? guest : null;
    }

    internal static async Task<EmergenceLiveRoom?> CreateAsync(MongoDbContext db, string scope, CancellationToken ct, bool audience = false)
    {
        var rooms = Rooms(db);
        var idx = Builders<EmergenceLiveRoom>.IndexKeys;
        await rooms.Indexes.CreateManyAsync([
            new(idx.Ascending(r => r.ExpiresAt), new CreateIndexOptions { ExpireAfter = TimeSpan.Zero }),
            new(idx.Ascending(r => r.PreviewSlot), new CreateIndexOptions { Unique = true })
        ], ct);
        // 唯一槽位限制整个预览分支的匿名额度。邀请由服务端随机生成，不提供会场枚举。
        for (int slot = 0; slot < 3; slot++)
        {
            var room = new EmergenceLiveRoom
            {
                Id = "p" + Guid.NewGuid().ToString("N"), ProjectId = scope, Audience = audience,
                OwnerId = "live-guest-" + Guid.NewGuid().ToString("N"), ExpiresAt = DateTime.UtcNow.AddDays(7),
                PreviewSlot = DeploymentScope.CurrentDurable + "/" + slot,
                Seed = "如果明天能少做一件重复的事，你会选哪件？", SourceTitle = "从门店报名到你的工作"
            };
            try
            {
                await rooms.InsertOneAsync(room, cancellationToken: ct);
                return room;
            }
            catch (MongoWriteException e) when (e.WriteError.Category == ServerErrorCategory.DuplicateKey) { }
        }
        return null;
    }

    internal static async Task<(LiveView? View, string? Error)> UpdateAsync(MongoDbContext db, string id, string guest,
        string? member, Func<EmergenceLiveRoom, string?> change, CancellationToken ct,
        Func<EmergenceLiveRoom, Task>? beforeSave = null)
    {
        if (Scope is not { } scope || !ValidId(id)) return (null, null);
        var rooms = Rooms(db);
        var filter = Active(scope) & F.Eq(r => r.Id, id);
        for (var attempt = 0; attempt < 24; attempt++)
        {
            var room = await rooms.Find(filter).FirstOrDefaultAsync(ct);
            if (room == null || room.Audience) return (null, null);
            var version = room.Version;
            var error = change(room);
            if (error != null) return (null, error);
            if (room.Ideas.Count > 60 || room.Submissions.Count > 300)
                return (null, "本次预演的名额已用完，仍可回看已公开的想法。");
            if (room.Version != version && beforeSave != null) await beforeSave(room);
            if (room.Version == version || (await rooms.ReplaceOneAsync(filter & F.Eq(r => r.Version, version),
                    room, cancellationToken: ct)).MatchedCount == 1)
                return (room.View(member ?? guest, false, guest), null);
            await Task.Delay(Random.Shared.Next(5, 55), ct);
        }
        return (null, "会场正在更新，原文已保留，请重试。");
    }
}
