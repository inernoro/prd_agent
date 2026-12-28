using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Core.Interfaces;

namespace PrdAgent.Api.Services;

/// <summary>应急次数跟随用户，不跟随设备、密码、SSO 回调或普通登录失败计数。</summary>
internal static class EmergencyPasswordLogin
{
    internal const int Limit = 3;
    internal const string Offered = "SSO_EMERGENCY_PASSWORD_AVAILABLE";
    internal const string Expired = "SSO_EMERGENCY_PASSWORD_EXPIRED";
    internal const string Cookie = "__Host-map-emergency";
    private const string Purpose = "MAP.Miduo.EmergencyPassword.v2";
    internal sealed record Evidence(string AuditId, string ExternalIdHash, string UserId, string Username, string SubjectHash, string Generation, long SettingsVersion)
    {
        internal bool MatchesUsername(string username) => !string.IsNullOrWhiteSpace(Username) && Username == username;
    }

    private static CookieOptions Options() => new()
    {
        HttpOnly = true, Secure = true, SameSite = SameSiteMode.Strict, Path = "/", MaxAge = TimeSpan.FromMinutes(5),
    };

    internal static bool CanOffer(string clientType, bool disabled, bool emptyMobile, string? idHash, string outcome)
        => clientType == "admin" && disabled && emptyMobile && !string.IsNullOrEmpty(idHash) && outcome == "unbound";

    internal static bool Approved(User user, string? idHash) =>
        !string.IsNullOrEmpty(idHash) && user.EmergencyPasswordIdentity == idHash
        && user.EmergencyPasswordUntil > DateTime.UtcNow && !string.IsNullOrEmpty(user.EmergencyPasswordGeneration);

    internal static bool Eligible(User user) =>
        user.Status == UserStatus.Active && Remaining(user).HasValue && user.MiduoSsoUserIdHash == null
        && !string.IsNullOrEmpty(user.PasswordHash)
        && user.Role != UserRole.ADMIN && !string.Equals(user.SystemRoleKey, "admin", StringComparison.OrdinalIgnoreCase)
        && !string.Equals(user.UserId, "root", StringComparison.OrdinalIgnoreCase);

    internal static async Task<bool> CanUseAsync(HttpContext context, User account, CancellationToken ct)
    {
        if (!Eligible(account)) return false;
        var permissions = await context.RequestServices.GetRequiredService<IAdminPermissionService>()
            .GetEffectivePermissionsAsync(account.UserId, false, ct);
        return permissions.Contains(AdminPermissionCatalog.Access, StringComparer.OrdinalIgnoreCase)
            && !permissions.Intersect(new[] { AdminPermissionCatalog.Super, AdminPermissionCatalog.UsersWrite,
                AdminPermissionCatalog.SettingsWrite }, StringComparer.OrdinalIgnoreCase).Any();
    }

    internal static void Offer(HttpContext context, string auditId, string idHash, User account, DateTime? settingsUpdatedAt)
    {
        var protector = context.RequestServices.GetRequiredService<IDataProtectionProvider>()
            .CreateProtector(Purpose).ToTimeLimitedDataProtector();
        if (!Approved(account, idHash)) throw new InvalidOperationException("Emergency authorization unavailable");
        var evidence = new Evidence(auditId, idHash, account.UserId, account.Username, account.MiduoSsoSubjectHash!,
            account.EmergencyPasswordGeneration!, settingsUpdatedAt?.Ticks ?? 0);
        context.Response.Cookies.Append(Cookie, protector.Protect(JsonSerializer.Serialize(evidence), TimeSpan.FromMinutes(5)), Options());
    }

    internal static void Clear(HttpContext context)
    {
        if (context.Request.Cookies.ContainsKey(Cookie)) context.Response.Cookies.Delete(Cookie, Options());
    }

    internal static Evidence? Read(HttpContext context, DateTime? settingsUpdatedAt)
    {
        if (!context.Request.Cookies.TryGetValue(Cookie, out var value) || string.IsNullOrEmpty(value)) return null;
        try
        {
            var protector = context.RequestServices.GetRequiredService<IDataProtectionProvider>()
                .CreateProtector(Purpose).ToTimeLimitedDataProtector();
            var evidence = JsonSerializer.Deserialize<Evidence>(protector.Unprotect(value));
            if (evidence == null || evidence.SettingsVersion != (settingsUpdatedAt?.Ticks ?? 0)) return null;
            return evidence;
        }
        catch (Exception ex) when (ex is CryptographicException or JsonException or FormatException) { return null; }
    }

    // 同一份异常回执只能成功申领一次，即使同时在多个浏览器重放也不能给多个账号使用。
    internal static async Task<bool> ClaimAsync(IMongoCollection<ApiRequestLog> logs, string auditId, string requestId, CancellationToken ct)
    {
        var result = await logs.UpdateOneAsync(x => x.Id == auditId && x.Direction == "outbound"
            && x.Path.EndsWith("/api/open/sso/validate-login-token") && x.ErrorCode == "SSO_PROFILE_INCOMPLETE"
            && x.EmergencyLoginRequestId == null,
            Builders<ApiRequestLog>.Update.Set(x => x.EmergencyLoginRequestId, requestId), cancellationToken: ct);
        return result.ModifiedCount == 1;
    }

    internal const string Exhausted = "EMERGENCY_PASSWORD_EXHAUSTED";

    internal static int? Remaining(User user)
    {
        if (user.UserType != UserType.Human || user.MiduoSsoSubjectType != "mobile"
            || string.IsNullOrWhiteSpace(user.MiduoSsoSubjectHash)) return null;
        if (!Approved(user, user.EmergencyPasswordIdentity)) return 0;
        return user.EmergencyPasswordUses is >= 0 and < Limit ? Limit - user.EmergencyPasswordUses : 0;
    }

    private static UpdateDefinition<User> Record(string action, string actor, string requestId)
        => Builders<User>.Update.PushEach(u => u.EmergencyPasswordHistory,
            new[] { new EmergencyPasswordEvent(action, DateTime.UtcNow, actor, requestId) }, slice: -100);

    internal static async Task<bool> UnlockAsync(IMongoCollection<User> users, User account, string? idHash,
        string actor, string requestId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(actor) || string.IsNullOrEmpty(idHash) || !Eligible(account)
            || string.Equals(actor, account.UserId, StringComparison.OrdinalIgnoreCase) || Remaining(account) != 0)
            return false;
        var update = Record("unlock", actor, requestId)
            .Set(x => x.EmergencyPasswordUses, 0)
            .Set(x => x.EmergencyPasswordIdentity, idHash)
            .Set(x => x.EmergencyPasswordUntil, DateTime.UtcNow.AddHours(24))
            .Set(x => x.EmergencyPasswordGeneration, Guid.NewGuid().ToString("N"));
        var f = Builders<User>.Filter;
        var same = f.Where(x => x.UserId == account.UserId && x.Status == UserStatus.Active
            && x.UserType == UserType.Human && x.MiduoSsoSubjectType == "mobile"
            && x.MiduoSsoSubjectHash == account.MiduoSsoSubjectHash && x.MiduoSsoUserIdHash == null
            && x.Role == account.Role && x.SystemRoleKey == account.SystemRoleKey
            && x.EmergencyPasswordGeneration == account.EmergencyPasswordGeneration);
        var available = f.Eq(x => x.EmergencyPasswordIdentity, null)
            | f.Lte(x => x.EmergencyPasswordUntil, DateTime.UtcNow)
            | f.Eq(x => x.EmergencyPasswordUses, Limit);
        var result = await users.UpdateOneAsync(same & available, update, cancellationToken: ct);
        return result.ModifiedCount == 1;
    }

    // 核验密码之后、交付登录结果之前原子扣次。同一轮解锁前的在途请求不得消耗新额度。
    internal static async Task<int?> ConsumeAsync(IMongoCollection<User> users, User verified, string requestId, CancellationToken ct)
    {
        if (!Eligible(verified) || Remaining(verified) is not > 0) return null;
        var f = Builders<User>.Filter;
        var available = f.Exists(x => x.EmergencyPasswordUses, false)
            | (f.Gte(x => x.EmergencyPasswordUses, 0) & f.Lt(x => x.EmergencyPasswordUses, Limit));
        var sameAccount = f.Where(x => x.UserId == verified.UserId && x.Status == UserStatus.Active
            && x.UserType == UserType.Human && x.PasswordHash == verified.PasswordHash
            && x.MiduoSsoSubjectType == "mobile" && x.MiduoSsoSubjectHash == verified.MiduoSsoSubjectHash
            && x.MiduoSsoUserIdHash == null && x.Role == verified.Role && x.SystemRoleKey == verified.SystemRoleKey
            && x.EmergencyPasswordIdentity == verified.EmergencyPasswordIdentity && x.EmergencyPasswordUntil > DateTime.UtcNow
            && x.EmergencyPasswordGeneration == verified.EmergencyPasswordGeneration);
        var updated = await users.FindOneAndUpdateAsync(sameAccount & available,
            Record("login", verified.UserId, requestId).Inc(x => x.EmergencyPasswordUses, 1),
            new FindOneAndUpdateOptions<User, User> { ReturnDocument = ReturnDocument.After }, ct);
        return updated == null ? null : Limit - updated.EmergencyPasswordUses;
    }

    internal static async Task ReleaseAsync(IMongoCollection<User> users, User verified, string requestId)
    {
        // 会话签发失败仅撤回本次预扣，不修改管理员已解锁的新一轮次数。
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await users.UpdateOneAsync(u => u.UserId == verified.UserId && u.EmergencyPasswordUses > 0
            && u.EmergencyPasswordGeneration == verified.EmergencyPasswordGeneration
            && u.EmergencyPasswordHistory.Any(e => e.Action == "login" && e.RequestId == requestId)
            && !u.EmergencyPasswordHistory.Any(e => e.Action == "issue_failed" && e.RequestId == requestId),
            Record("issue_failed", verified.UserId, requestId).Inc(u => u.EmergencyPasswordUses, -1),
            cancellationToken: deadline.Token);
    }

    internal static async Task NotifyAsync(AdminNotificationEventService notifications, ILogger logger,
        string userId, string requestId, int remaining)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        try
        {
            var message = remaining == 0
                ? "该账号的 3 次应急登录已用完。请在团队协作中核实身份后解锁。"
                : $"该账号还可使用 {remaining} 次应急密码登录。请核查单点登录异常。";
            await notifications.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "api-request-alert", Section = AdminNotificationSections.Admin, Level = "warning",
                Title = remaining == 0 ? "应急密码登录次数已用完" : "用户已通过应急密码登录",
                Message = $"{message} MAP 账号编号 {userId}，请求追踪号 {requestId}",
                ActionLabel = "查看团队协作", ActionUrl = "/users",
            }, "system", deadline.Token);
        }
        catch (Exception ex)
        {
            logger.LogError("Emergency password alert failed. requestId={RequestId} errorType={Type}", requestId, ex.GetType().Name);
        }
    }
}
