using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using MongoDB.Driver;
using PrdAgent.Api.Authentication;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.AccountAudit;

public sealed record ViewGrant(string Actor, string Target, string ParentSession, int ParentVersion,
    DateTime ExpiresAt, string EventId, string OperationId, string? ParentRevision = null);

public sealed class AuditSessions(ICacheManager cache, IAuthSessionService sessions, MongoDbContext db,
    IAdminPermissionService permissions)
{
    public const string View = "lab-view";
    public static string Ref(string? id) => string.IsNullOrEmpty(id) ? "unknown" :
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)))[..32].ToLowerInvariant();

    public static string GrantKey(string key) => DeploymentScope.ScopeDurableIdempotencyKey("auth:view:" + Ref(key));

    public static async Task<bool> DirectAsync(ICacheManager cache, string userId, string client, string key)
    {
        var session = await cache.GetAsync<AuthRefreshSession>(CacheKeys.ForAuthRefresh(userId, client, key));
        return session != null && session.OriginUserId == userId && session.UserId == userId &&
               session.ClientType == client && session.SessionKey == key;
    }

    public async Task<bool> VerifyAsync(HttpContext http, ClaimsPrincipal principal, string sub, string? key)
    {
        if (string.IsNullOrEmpty(key)) return false;
        if (sub != AdminPermissionCatalog.RootUserId)
        {
            // A removed account must not be usable through an already signed access token.
            var state = await db.Users.Find(u => u.UserId == sub && u.Removal == null)
                .Project(u => new { u.Status, u.AccountRevision }).FirstOrDefaultAsync(http.RequestAborted);
            if (state == null || state.Status != UserStatus.Active ||
                state.AccountRevision != principal.FindFirst("accountRevision")?.Value) return false;
        }

        if (key.StartsWith(AuthRefreshSession.DirectAdminPrefix, StringComparison.Ordinal))
            return principal.FindFirst("clientType")?.Value == "admin" && principal.FindFirst("authType") == null &&
                await DirectAsync(cache, sub, "admin", key);
        if (principal.FindFirst("authType")?.Value != View)
            return !key.StartsWith("view-", StringComparison.Ordinal);

        if (!key.StartsWith("view-", StringComparison.Ordinal)) return false;
        var grant = await cache.GetAsync<ViewGrant>(GrantKey(key));
        if (grant == null || grant.Target != sub || grant.Actor == sub || grant.ExpiresAt <= DateTime.UtcNow ||
            !await DirectAsync(cache, grant.Actor, "admin", grant.ParentSession) ||
            await sessions.GetTokenVersionAsync(grant.Actor, "admin") != grant.ParentVersion) return false;
        if (grant.Actor != AdminPermissionCatalog.RootUserId &&
            !await db.Users.Find(u => u.UserId == grant.Actor && u.Status == UserStatus.Active && u.Removal == null &&
                u.AccountRevision == grant.ParentRevision)
                .AnyAsync(http.RequestAborted)) return false;
        var rights = await permissions.GetEffectivePermissionsAsync(grant.Actor,
            grant.Actor == AdminPermissionCatalog.RootUserId, http.RequestAborted);
        if (!rights.Contains(AdminPermissionCatalog.Super) &&
            !(rights.Contains(AdminPermissionCatalog.AccountSwitch) && rights.Contains(AdminPermissionCatalog.LabWrite)
              && rights.Contains(AdminPermissionCatalog.UsersWrite) && rights.Contains(AdminPermissionCatalog.Access))) return false;
        http.Features.Set(grant);
        return true;
    }

    public static async Task<AuditIdentity> ResolveAsync(HttpContext http, ICacheManager cache)
    {
        var user = http.User;
        var key = user.FindFirst("sessionKey")?.Value;
        var effective = user.FindFirst("sub")?.Value ?? user.FindFirst("boundUserId")?.Value ?? "unknown";
        var session = Ref(key);
        if (user.Identities.Count(i => i.IsAuthenticated) != 1)
            return new("unknown", "unknown", "unverified", "unknown");
        if (user.FindFirst("authType")?.Value == View && http.Features.Get<ViewGrant>() is { } grant &&
            grant.Target == effective && grant.ExpiresAt > DateTime.UtcNow)
            return new(grant.Actor, effective, View, session, Ref(grant.ParentSession), grant.EventId, grant.OperationId);
        if (CdsSsoSessions.IsDelegated(key))
        {
            var verified = http.Features.Get<CdsSsoSessions.VerifiedLogin>();
            // The verified login exposes a scoped session ID, not the external subject.
            return verified != null && verified.UserId == effective && verified.ExpiresAt > DateTime.UtcNow
                ? new("unknown", effective, "cds", Ref(verified.Id))
                : new("unknown", "unknown", "unverified", "unknown");
        }
        if (user.FindFirst("authType")?.Value is { } source)
            return new(user.FindFirst("appId")?.Value is { } app ? "app-" + Ref(app) : "unknown",
                effective, source, key == null ? Ref(user.FindFirst("stableSmokeKeyId")?.Value) : session);
        if (key != null && FederatedConsoleSessionPolicy.IsIndependentBrowserSession(user) &&
            await DirectAsync(cache, effective, "admin", key))
            return new(effective, effective, "map", session);
        return new("unknown", effective, "legacy", session);
    }

    public async Task<(string Key, ViewGrant Grant)> StartAsync(HttpContext http, AccountAuditEvent issued, int seconds)
    {
        var parent = http.User.FindFirst("sessionKey")!.Value;
        var grant = new ViewGrant(issued.Identity.ActorId, issued.TargetId!, parent,
            int.Parse(http.User.FindFirst("tv")!.Value), DateTime.UtcNow.AddSeconds(seconds),
            issued.EventId, issued.OperationId, http.User.FindFirst("accountRevision")?.Value);
        var key = "view-" + AccountAuditEvent.NewId();
        await cache.SetAsync(GrantKey(key), grant, TimeSpan.FromSeconds(seconds));
        return (key, grant);
    }

    public Task EndAsync(ClaimsPrincipal principal)
    {
        var key = principal.FindFirst("sessionKey")!.Value;
        return cache.RemoveAsync(GrantKey(key));
    }
}
