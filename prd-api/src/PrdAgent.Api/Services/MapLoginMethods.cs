using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.WebUtilities;
using MongoDB.Driver;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using StackExchange.Redis;

namespace PrdAgent.Api.Services;

public sealed class MapLoginSettings(IConfiguration config, CdsSsoSettings cds)
{
    public const string Path = "/api/v1/auth/methods";
    public const string GoogleCallback = Path + "/google/callback";
    public const string Google = "google";
    public const string Passkey = "passkey";
    public string ClientId => cds.ClientId;
    internal Uri? Issuer => cds.Issuer;
    public bool GoogleEnabled => Issuer is not null && Origin is not null && GoogleScope is not null
        && cds.RedirectUri?.GetLeftPart(UriPartial.Authority) == Origin;
    // Only Google account links are portable within a trusted preview project and database.
    // Passkeys, browser flows and production credentials stay scoped to their own sites.
    internal string? GoogleScope => cds.IsProjectClient ? cds.Scope : cds.PreviewBindingScope;
    internal string? ScopeFor(string provider) => provider == Google ? GoogleScope : Origin;
    public string? Origin { get; } = ReadOrigin(config["MapLogin:Origin"])
        ?? ReadOrigin(cds.RedirectUri?.GetLeftPart(UriPartial.Authority));
    public bool PasskeyEnabled { get; } = config.GetValue("MapLogin:PasskeyEnabled", true);

    private static string? ReadOrigin(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (!CdsSsoSettings.TryHttps(value, out var uri) || uri!.AbsolutePath != "/" || uri.HostNameType != UriHostNameType.Dns)
            throw new InvalidOperationException("MapLogin:Origin must be an HTTPS origin with a DNS hostname.");
        return uri.GetLeftPart(UriPartial.Authority);
    }

    // Never derive the RP, callback or binding scope from an untrusted Host or Origin header.
    public bool Matches(HttpRequest request) => Origin is not null &&
        (cds.RedirectUri?.GetLeftPart(UriPartial.Authority) == Origin ? cds.IsForRequest(request)
            : string.Equals(request.Host.Value, new Uri(Origin).Authority, StringComparison.OrdinalIgnoreCase));

    public bool IsSameOrigin(HttpRequest request) => Matches(request) && request.Headers.Origin.ToString() == Origin;
    internal static bool Eligible(User? user) =>
        user is { Status: UserStatus.Active, UserType: UserType.Human, MustResetPassword: false, UserId.Length: > 0 }
            && user.UserId != AdminPermissionCatalog.RootUserId;

    internal string BindingKey(string provider, string subject) => Digest($"{ScopeFor(provider)}\n{provider}\n{subject}");
    internal static string Digest(string input) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(input)));
}

/// <summary>只在直接验证 MAP 密码或企业身份后签发。刷新、应急、代登录和第三方登录均不能续签。</summary>
public sealed class MapLoginProof(MapLoginSettings settings, IDataProtectionProvider protection, ILogger<MapLoginProof> logger)
{
    private const string Name = "__Host-map-login-verification";
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(5);
    private ITimeLimitedDataProtector Protector(string userId, string sessionKey) =>
        protection.CreateProtector("MAP.LoginMethods.Verify.v1", settings.Origin!, userId, sessionKey).ToTimeLimitedDataProtector();

    public void Record(HttpRequest request, User user, string sessionKey)
    {
        if (!settings.IsSameOrigin(request) || !MapLoginSettings.Eligible(user)) return;
        try
        {
            request.HttpContext.Response.Cookies.Append(Name, Protector(user.UserId, sessionKey).Protect("verified", Lifetime),
                new CookieOptions { Secure = true, HttpOnly = true, SameSite = SameSiteMode.Lax, Path = "/", MaxAge = Lifetime });
        }
        catch (Exception e) when (e is CryptographicException or InvalidOperationException)
        {
            // The original login remains valid, but no binding changes are authorized.
            logger.LogError("MAP login method verification unavailable ({Reason})", e.GetType().Name);
        }
    }

    public bool Verified(HttpRequest request, string userId, string sessionKey)
    {
        if (!settings.Matches(request) || !request.Cookies.TryGetValue(Name, out var proof)) return false;
        try { return Protector(userId, sessionKey).Unprotect(proof) == "verified"; }
        catch (CryptographicException) { return false; }
    }
}

/// <summary>临时挑战按用途、站点和会话隔离。GETDEL 保证并发提交至多成功一次。</summary>
public sealed class LoginChallenges(IDatabase cache, MapLoginSettings settings, IDataProtectionProvider protection)
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(5);
    public static string RandomId() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
    private string Key(string purpose, string id) => "map:login:v1:" + MapLoginSettings.Digest($"{settings.Origin}\n{purpose}\n{id}");

    public async Task<string> IssueAsync<T>(string purpose, T data)
    {
        var id = RandomId();
        var key = Key(purpose, id);
        var protectedData = protection.CreateProtector(key).ToTimeLimitedDataProtector().Protect(JsonSerializer.Serialize(data), Lifetime);
        if (!await cache.StringSetAsync(key, protectedData, Lifetime, false, When.NotExists))
            throw new InvalidOperationException("Login challenge was not stored.");
        return id;
    }

    public async Task<T?> ConsumeAsync<T>(string purpose, string? id) where T : class
    {
        if (id is not { Length: 43 }) return null;
        var key = Key(purpose, id);
        var data = await cache.StringGetDeleteAsync(key);
        if (data.IsNullOrEmpty) return null;
        try { return JsonSerializer.Deserialize<T>(protection.CreateProtector(key).ToTimeLimitedDataProtector().Unprotect(data.ToString())); }
        catch (Exception e) when (e is CryptographicException or JsonException) { return null; }
    }
}

public interface IMapLoginStore
{
    Task<List<MapLoginBinding>> ListAsync(string userId, CancellationToken ct);
    Task<MapLoginBinding?> FindAsync(string provider, string subject, CancellationToken ct);
    Task<bool> AddAsync(MapLoginBinding binding, CancellationToken ct);
    Task<bool> RemoveAsync(string userId, string bindingId, CancellationToken ct);
    Task<bool> UseAsync(MapLoginBinding binding, long counter, CancellationToken ct);
}

public sealed class MapLoginStore(MongoDbContext db, MapLoginSettings settings) : IMapLoginStore
{
    private readonly IMongoCollection<MapLoginBinding> _bindings = db.MapLoginBindings;

    private FilterDefinition<MapLoginBinding> Owned(string userId)
    {
        var origin = settings.Origin;
        var google = settings.GoogleScope;
        return Builders<MapLoginBinding>.Filter.Where(b => b.UserId == userId &&
            ((b.Provider == MapLoginSettings.Passkey && b.Origin == origin)
             || (google != null && b.Provider == MapLoginSettings.Google && b.Origin == google)));
    }

    public Task<List<MapLoginBinding>> ListAsync(string userId, CancellationToken ct) =>
        _bindings.Find(Owned(userId)).SortBy(b => b.CreatedAt).ToListAsync(ct);

    public async Task<MapLoginBinding?> FindAsync(string provider, string subject, CancellationToken ct)
    {
        var key = settings.BindingKey(provider, subject);
        var scope = settings.ScopeFor(provider);
        if (scope is null) return null;
        return await _bindings.Find(b => b.Id == key && b.Origin == scope && b.Provider == provider).FirstOrDefaultAsync(ct);
    }

    public async Task<bool> AddAsync(MapLoginBinding binding, CancellationToken ct)
    {
        try { await _bindings.InsertOneAsync(binding, cancellationToken: ct); return true; }
        catch (MongoWriteException e) when (e.WriteError?.Category == ServerErrorCategory.DuplicateKey) { return false; }
    }

    public async Task<bool> RemoveAsync(string userId, string bindingId, CancellationToken ct) =>
        (await _bindings.DeleteOneAsync(Owned(userId) & Builders<MapLoginBinding>.Filter.Eq(b => b.BindingId, bindingId), ct)).DeletedCount == 1;

    // A removed or replaced credential, or another successful assertion advancing the counter, invalidates this attempt.
    public async Task<bool> UseAsync(MapLoginBinding binding, long counter, CancellationToken ct) =>
        (await _bindings.UpdateOneAsync(b => b.Id == binding.Id && b.BindingId == binding.BindingId
                && b.Provider == binding.Provider && b.Origin == settings.ScopeFor(binding.Provider) && b.UserId == binding.UserId && b.SignatureCounter == binding.SignatureCounter,
            Builders<MapLoginBinding>.Update.Set(b => b.SignatureCounter, counter).Set(b => b.LastUsedAt, DateTime.UtcNow),
            cancellationToken: ct)).MatchedCount == 1;
}
