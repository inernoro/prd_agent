using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

public sealed class CdsSsoSessions(CdsSsoSettings settings, CdsSsoClient client, MongoDbContext db, IDataProtectionProvider protection)
{
    internal enum BindingResult
    {
        Linked,
        AuthorizationExpired,
        AccountConflict
    }

    private const string SessionPrefix = "cds-";
    internal static readonly TimeSpan RedeemLifetime = TimeSpan.FromMinutes(1);
    private readonly IMongoCollection<CdsSsoSession> _sessions = db.CdsSsoSessions;
    private readonly IMongoCollection<CdsSsoAccountBinding> _bindings = db.CdsSsoAccountBindings;
    private readonly IDataProtector _protector = protection.CreateProtector("MAP.CdsSso.Session.v1", settings.Scope);
    private readonly IDataProtector _gatewayCheck = protection.CreateProtector("MAP.CdsSso.GatewayCheck.v1", settings.Scope);

    internal static bool IsDelegated(string? sessionKey) => sessionKey?.StartsWith(SessionPrefix, StringComparison.Ordinal) == true;
    internal static string SessionKey(string proof) => SessionPrefix + proof;

    internal async Task<bool> AddAsync(string sessionKey, CdsSsoDelegation delegation, CancellationToken ct)
    {
        try
        {
            await _sessions.InsertOneAsync(new CdsSsoSession
            {
                Id = SessionId(sessionKey),
                ExpiresAt = delegation.ExpiresAt,
                RedeemBy = DateTime.UtcNow.Add(RedeemLifetime),
                Ciphertext = _protector.Protect(JsonSerializer.Serialize(delegation))
            }, cancellationToken: ct);
            return true;
        }
        catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            return false;
        }
    }

    internal async Task<CdsSsoDelegation?> ReadPendingAsync(string sessionKey, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var id = SessionId(sessionKey);
        return Read(await _sessions.Find(x => x.Id == id && !x.Redeemed && x.RedeemBy > now && x.ExpiresAt > now)
            .FirstOrDefaultAsync(ct));
    }

    internal async Task<CdsSsoDelegation?> RedeemAsync(string sessionKey, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var id = SessionId(sessionKey);
        var session = await _sessions.FindOneAndUpdateAsync(
            x => x.Id == id && !x.Redeemed && x.RedeemBy > now && x.ExpiresAt > now,
            Builders<CdsSsoSession>.Update.Set(x => x.Redeemed, true), cancellationToken: ct);
        return Read(session);
    }

    // 只在当前请求通过 JWT、站点、绑定和 CDS 在线授权校验之后产生。Id 是库内散列标识。
    internal sealed record VerifiedLogin(string Id, string UserId, DateTime ExpiresAt);

    private sealed record GatewayCheck(VerifiedLogin Login, string Role, int Version);

    internal string ProtectGatewayCheck(VerifiedLogin login, string role, int version) =>
        _gatewayCheck.Protect(JsonSerializer.Serialize(new GatewayCheck(login, role, version)));

    // No browser tokens, delegation or authority to issue a login. Only the originating
    // MAP deployment can open this check, and it repeats the live MAP and CDS checks.
    internal async Task<bool> VerifyGatewayAsync(string proof, IAuthSessionService localSessions,
        IAdminPermissionService permissions, CancellationToken ct)
    {
        GatewayCheck? check;
        try { check = JsonSerializer.Deserialize<GatewayCheck>(_gatewayCheck.Unprotect(proof)); }
        catch (CryptographicException) { return false; }
        if (check is null || check.Version < 1 || check.Login.ExpiresAt <= DateTime.UtcNow) return false;
        var login = check.Login;
        if (await localSessions.GetTokenVersionAsync(login.UserId, "admin", ct) != check.Version)
        {
            await _sessions.DeleteOneAsync(x => x.Id == login.Id, ct);
            return false;
        }
        if (await VerifyByIdAsync(login.Id, login.UserId, check.Role, login.ExpiresAt, ct) is null) return false;
        if (!LlmGatewayConsoleAccessPolicy.HasPermission(
            await permissions.GetEffectivePermissionsAsync(login.UserId, false, ct)))
            return false;
        await localSessions.TouchAsync(login.UserId, "admin", login.Id, ct);
        return true;
    }

    internal Task<VerifiedLogin?> VerifyCurrentAsync(string sessionKey, string userId, string? role,
        DateTime tokenExpiresAt, CancellationToken ct) =>
        VerifyByIdAsync(SessionId(sessionKey), userId, role, tokenExpiresAt, ct);

    private async Task<VerifiedLogin?> VerifyByIdAsync(string id, string userId, string? role,
        DateTime tokenExpiresAt, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var delegation = Read(await _sessions.Find(x => x.Id == id && x.Redeemed && x.ExpiresAt > now).FirstOrDefaultAsync(ct));
        if (delegation is null || delegation.BindingSession is not null || delegation.LocalAccount != userId) return null;

        var user = await FindLoginUserAsync(userId, ct);
        if (user is not null && user.Role.ToString() == role && await IsAuthorizedAsync(delegation, ct))
            return new VerifiedLogin(id, userId, tokenExpiresAt < delegation.ExpiresAt ? tokenExpiresAt : delegation.ExpiresAt);

        await _sessions.DeleteOneAsync(x => x.Id == id, ct);
        return null;
    }

    internal async Task<bool> IsAuthorizedAsync(CdsSsoDelegation delegation, CancellationToken ct)
    {
        if (delegation.ExpiresAt <= DateTime.UtcNow
            || !await IsAccountBoundAsync(delegation.Subject, delegation.LocalAccount, ct)) return false;
        return await HasValidAuthorizationAsync(delegation, ct);
    }

    // Query only the verified subject's exact keys, never scan bindings or
    // associate two people by username. Keep old rows usable by older previews.
    private readonly string[] _bindingScopes = new[] { settings.PreviewBindingScope ?? settings.Scope, settings.Scope }
        .Concat(settings.LegacyBindingScopes).Distinct(StringComparer.Ordinal).ToArray();

    private async Task<List<CdsSsoAccountBinding>> LinksAsync(string subject, CancellationToken ct)
    {
        var keys = _bindingScopes.Select(scope => ScopeId($"{scope}|{subject}")).ToArray();
        var rows = await _bindings.Find(Builders<CdsSsoAccountBinding>.Filter.In(x => x.Id, keys)).ToListAsync(ct);
        return keys.Select((key, i) => rows.Find(x => x.Id == key && x.Scope == ScopeId(_bindingScopes[i])))
            .OfType<CdsSsoAccountBinding>().ToList();
    }

    private static IEnumerable<string> Accounts(CdsSsoAccountBinding row) =>
        row.AdditionalAccounts.Prepend(row.LocalAccount);

    internal async Task<(string? Account, bool Choose)> ResolveLoginAsync(string subject, CancellationToken ct)
    {
        var configured = settings.LocalAccount(subject);
        if (configured is not null) return (configured, false);
        return ResolvePreference(await LinksAsync(subject, ct), ScopeId(_bindingScopes[0]));
    }

    internal static (string? Account, bool Choose) ResolvePreference(IReadOnlyList<CdsSsoAccountBinding> links, string primaryScope)
    {
        if (links.Count == 0) return (null, false);
        static string DefaultFor(CdsSsoAccountBinding link) =>
            link.PreferredAccount is { } saved && Accounts(link).Contains(saved, StringComparer.Ordinal)
                ? saved : link.LocalAccount;

        var first = links[0];
        // Merely linking an additional account creates a project row. It is
        // not an instruction to replace an existing login preference.
        if (first.Scope == primaryScope && first.PreferredAccount is { } selected
            && Accounts(first).Contains(selected, StringComparer.Ordinal))
            return (selected, false);
        var start = first.Scope == primaryScope && links.Count > 1 ? 1 : 0;
        var preferred = DefaultFor(links[start]);
        return (preferred, links.Skip(start + 1).Any(other => DefaultFor(other) != preferred));
    }

    internal async Task<IReadOnlyList<string>> BoundAccountsAsync(string subject, CancellationToken ct)
    {
        var configured = settings.LocalAccount(subject);
        if (configured is not null) return [configured];
        return (await LinksAsync(subject, ct)).SelectMany(Accounts).Distinct(StringComparer.Ordinal).ToArray();
    }

    internal async Task<IReadOnlyList<User>> BoundLoginUsersAsync(string subject, CancellationToken ct)
    {
        var users = new List<User>();
        foreach (var account in await BoundAccountsAsync(subject, ct))
        {
            if (await FindLoginUserAsync(account, ct) is { } user) users.Add(user);
        }
        return users;
    }

    private async Task<bool> IsAccountBoundAsync(string subject, string localAccount, CancellationToken ct)
        => (await BoundAccountsAsync(subject, ct)).Contains(localAccount, StringComparer.Ordinal);

    internal async Task RememberAccountAsync(string subject, string localAccount, CancellationToken ct)
    {
        if (settings.LocalAccount(subject) is not null || !await IsAccountBoundAsync(subject, localAccount, ct)) return;
        // Promote only a verified, explicitly selected legacy account.
        if (settings.PreviewBindingScope is not null) await StoreLinkAsync(subject, localAccount, ct);
        var id = BindingId(subject);
        var filter = Builders<CdsSsoAccountBinding>.Filter.Eq(x => x.Id, id)
            & (Builders<CdsSsoAccountBinding>.Filter.Eq(x => x.LocalAccount, localAccount)
                | Builders<CdsSsoAccountBinding>.Filter.AnyEq(x => x.AdditionalAccounts, localAccount));
        await _bindings.UpdateOneAsync(filter, Builders<CdsSsoAccountBinding>.Update.Set(x => x.PreferredAccount, localAccount),
            cancellationToken: ct);
    }

    internal async Task<BindingResult> BindAsync(CdsSsoDelegation delegation, CancellationToken ct)
    {
        if (delegation.ExpiresAt <= DateTime.UtcNow || !await HasValidAuthorizationAsync(delegation, ct))
            return BindingResult.AuthorizationExpired;
        var configured = settings.LocalAccount(delegation.Subject);
        if (configured is not null)
            return configured == delegation.LocalAccount ? BindingResult.Linked : BindingResult.AccountConflict;

        return await StoreLinkAsync(delegation.Subject, delegation.LocalAccount, ct);
    }

    private async Task<BindingResult> StoreLinkAsync(string subject, string account, CancellationToken ct)
    {
        var id = BindingId(subject);
        var scope = ScopeId(_bindingScopes[0]);
        try
        {
            await _bindings.InsertOneAsync(new CdsSsoAccountBinding
            {
                Id = id, Scope = scope, LocalAccount = account
            }, cancellationToken: ct);
            return BindingResult.Linked;
        }
        catch (MongoWriteException ex) when (ex.WriteError.Category == ServerErrorCategory.DuplicateKey)
        {
            var updated = await _bindings.UpdateOneAsync(x => x.Id == id && x.Scope == scope && x.LocalAccount != account,
                Builders<CdsSsoAccountBinding>.Update.AddToSet(x => x.AdditionalAccounts, account), cancellationToken: ct);
            if (updated.MatchedCount > 0 || await IsAccountBoundAsync(subject, account, ct))
                return BindingResult.Linked;
            return BindingResult.AccountConflict;
        }
    }

    internal async Task<bool> HasBindingAsync(string userId, CancellationToken ct)
    {
        if (settings.HasLocalAccount(userId)) return true;
        var scopes = _bindingScopes.Select(ScopeId).ToArray();
        var filter = Builders<CdsSsoAccountBinding>.Filter.In(x => x.Scope, scopes)
            & (Builders<CdsSsoAccountBinding>.Filter.Eq(x => x.LocalAccount, userId)
                | Builders<CdsSsoAccountBinding>.Filter.AnyEq(x => x.AdditionalAccounts, userId));
        return await _bindings.Find(filter).AnyAsync(ct);
    }

    internal async Task<bool> HasValidAuthorizationAsync(CdsSsoDelegation delegation, CancellationToken ct)
    {
        var identity = await client.GetIdentityAsync(delegation.AccessToken, ct);
        return identity?.Subject == delegation.Subject;
    }

    private string BindingId(string subject) => ScopeId($"{_bindingScopes[0]}|{subject}");
    private static string ScopeId(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    internal async Task<User?> FindLoginUserAsync(string localAccount, CancellationToken ct)
    {
        if (localAccount == AdminPermissionCatalog.RootUserId) return null;
        var user = await db.Users.Find(u => u.UserId == localAccount).FirstOrDefaultAsync(ct);
        return user is { Status: UserStatus.Active, UserType: UserType.Human, MustResetPassword: false } ? user : null;
    }

    private CdsSsoDelegation? Read(CdsSsoSession? session) => session is null ? null
        : JsonSerializer.Deserialize<CdsSsoDelegation>(_protector.Unprotect(session.Ciphertext));

    // Derive the ID from the unguessable handoff, so MongoDB enforces one callback using its native _id index.
    private string SessionId(string key)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"{settings.Scope}|{key}"));
        return new Guid(hash.AsSpan(0, 16)).ToString("N");
    }
}
