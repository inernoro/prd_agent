using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

namespace PrdAgent.Api.Services;

public sealed record CdsSsoSettings(Uri? Issuer, string ClientId, Uri? RedirectUri)
{
    private readonly Dictionary<string, string> _accounts = new(StringComparer.Ordinal);
    private readonly HashSet<IPAddress> _trustedProxyIps = [];
    internal const string ForwardedHostHeader = "X-CDS-Forwarded-Host";
    public const string AuthPath = "/api/v1/auth/cds";
    public const string CallbackPath = AuthPath + "/callback";
    public const string ReadyCookie = "__Host-map-cds-project-ready";
    public bool IsProjectClient => ClientId.StartsWith("cds-site:project:", StringComparison.Ordinal);

    public string ProjectCheckUrl(string action) => QueryHelpers.AddQueryString(
        new Uri(Issuer!, $"/api/hosted-sso/project-{action}").AbsoluteUri, "client_id", ClientId);

    public bool IsForRequest(HttpRequest request)
    {
        if (RedirectUri is null) return false;
        var host = request.Host.Value;
        var peer = request.HttpContext.Connection.RemoteIpAddress;
        if (peer is not null && _trustedProxyIps.Contains(NormalizeProxyIp(peer))
            && request.Headers.TryGetValue(ForwardedHostHeader, out var forwardedHost))
        {
            if (forwardedHost.Count != 1) return false;
            host = forwardedHost[0];
        }
        return string.Equals(host, RedirectUri.Authority, StringComparison.OrdinalIgnoreCase);
    }

    public string Scope => $"{Issuer}|{ClientId}|{RedirectUri}";
    // Only account links cross previews. Flow cookies, delegation keys and OIDC
    // audiences continue to use the exact site above.
    internal string? PreviewBindingScope { get; private set; }
    internal string? PreviewProjectId { get; private set; }
    internal IReadOnlyList<string> LegacyBindingScopes { get; private set; } = [];

    private sealed record PreviewBindingSites(string Issuer, string ProjectId, string Database,
        Dictionary<string, string> Sites);

    private void ReadBindingSites(IConfiguration config)
    {
        var project = config["CDS_PROJECT_ID"];
        var database = config["MongoDB:DatabaseName"];
        if (IsProjectClient || config["CDS_PREVIEW_SSO_TRUST_GATEWAY"] != "1"
            || string.IsNullOrWhiteSpace(project) || string.IsNullOrWhiteSpace(database)
            || project.Contains('|') || database.Contains('|')) return;

        PreviewProjectId = project;
        PreviewBindingScope = $"{Issuer}|map-preview-bindings-v1|{project}|{database}";
        var raw = config["CdsSso:PreviewBindingSites"];
        if (string.IsNullOrWhiteSpace(raw)) return;
        // Administrator-supplied inventory of pre-migration sites. Never infer
        // other branches from the request host, a slug prefix or an account name.
        PreviewBindingSites? catalog;
        try { catalog = JsonSerializer.Deserialize<PreviewBindingSites>(raw); }
        catch (JsonException) { return; }
        if (catalog?.Sites is not { Count: > 0 and <= 256 } || catalog.Issuer != Issuer!.AbsoluteUri
            || catalog.ProjectId != project || catalog.Database != database) return;
        var scopes = new List<string>();
        foreach (var (branch, address) in catalog.Sites)
        {
            if (branch.Length is < 1 or > 240 || branch.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.'))
                || !TryHttps(address, out var origin) || origin!.AbsolutePath != "/"
                || origin.IdnHost == Issuer.IdnHost)
                return;
            scopes.Add($"{Issuer}|cds-site:{branch}|{new Uri(origin, CallbackPath)}");
        }
        LegacyBindingScopes = scopes;
    }
    internal string? LocalAccount(string subject) => _accounts.GetValueOrDefault(subject);
    internal bool HasLocalAccount(string userId) => _accounts.ContainsValue(userId);

    public static CdsSsoSettings Read(IConfiguration config)
    {
        if (!config.GetValue<bool>("CdsSso:Enabled")) return new(null, "", null);

        var clientId = config["CdsSso:ClientId"]?.Trim() ?? "";
        if (!TryHttps(config["CdsSso:Issuer"], out var issuer) || issuer!.AbsolutePath != "/api/oidc"
            || !TryHttps(config["CdsSso:RedirectUri"], out var redirect) || redirect!.AbsolutePath != CallbackPath
            || issuer.IdnHost == redirect.IdnHost
            || !clientId.StartsWith("cds-site:", StringComparison.Ordinal)
            || clientId.Length is < 10 or > 256 || clientId.Any(c => char.IsWhiteSpace(c) || char.IsControl(c)))
            throw new InvalidOperationException("CDS SSO needs a trusted HTTPS issuer, a CDS site client ID and the exact MAP callback URL.");

        var settings = new CdsSsoSettings(issuer, clientId, redirect);
        settings.ReadBindingSites(config);
        foreach (var entry in config.GetSection("CdsSso:TrustedProxyIps").GetChildren())
        {
            if (!IPAddress.TryParse(entry.Value, out var peer))
                throw new InvalidOperationException("CdsSso:TrustedProxyIps requires individual proxy IP addresses.");
            settings._trustedProxyIps.Add(NormalizeProxyIp(peer));
        }
        foreach (var entry in config.GetSection("CdsSso:Accounts").GetChildren())
        {
            var local = entry.Value?.Trim();
            if (entry.Key.Length is < 1 or > 128 || entry.Key.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '_' && c != '-')
                || string.IsNullOrEmpty(local) || local.Length > 128 || local.Any(char.IsControl))
                throw new InvalidOperationException("Invalid MAP account binding in CdsSso:Accounts.");
            settings._accounts.Add(entry.Key, local);
        }
        return settings;
    }

    internal static bool TryHttps(string? value, out Uri? uri) =>
        Uri.TryCreate(value, UriKind.Absolute, out uri) && uri.Scheme == Uri.UriSchemeHttps
        && uri.Host.Length > 0 && uri.UserInfo.Length == 0 && uri.Query.Length == 0 && uri.Fragment.Length == 0;

    private static IPAddress NormalizeProxyIp(IPAddress peer) => peer.IsIPv4MappedToIPv6 ? peer.MapToIPv4() : peer;
}

public sealed class CdsSsoClient
{
    internal static readonly TimeSpan MaxLifetime = TimeSpan.FromDays(30);
    private readonly CdsSsoSettings _settings;
    private readonly IHttpClientFactory _clients;
    private readonly ConfigurationManager<OpenIdConnectConfiguration>? _metadata;

    public CdsSsoClient(CdsSsoSettings settings, IHttpClientFactory clients)
    {
        _settings = settings;
        _clients = clients;
        if (settings.Issuer is not null)
        {
            _metadata = new ConfigurationManager<OpenIdConnectConfiguration>(
                settings.Issuer.AbsoluteUri + "/.well-known/openid-configuration",
                new MetadataRetriever(settings.Issuer),
                new HttpDocumentRetriever(_clients.CreateClient(nameof(CdsSsoClient))));
        }
    }

    internal async Task<string> AuthorizationUrlAsync(CdsSsoFlow flow, bool switchAccount, CancellationToken ct, bool useCurrentAccount = false)
    {
        var config = await _metadata!.GetConfigurationAsync(ct);
        var query = new Dictionary<string, string?>
        {
            ["client_id"] = _settings.ClientId,
            ["redirect_uri"] = _settings.RedirectUri!.AbsoluteUri,
            ["response_type"] = "code",
            ["scope"] = flow.PanelBinding ? "openid profile" : "openid",
            ["state"] = flow.State,
            ["nonce"] = flow.Nonce,
            ["code_challenge"] = Base64UrlEncoder.Encode(SHA256.HashData(Encoding.ASCII.GetBytes(flow.Verifier))),
            ["code_challenge_method"] = "S256"
        };
        if (switchAccount) query["prompt"] = "select_account";
        else if (useCurrentAccount) query["login_hint"] = "cds-current-account";
        return QueryHelpers.AddQueryString(config.AuthorizationEndpoint, query);
    }

    internal async Task<CdsSsoAuthorization?> RedeemAsync(string code, CdsSsoFlow flow, CancellationToken ct)
    {
        var config = await _metadata!.GetConfigurationAsync(ct);
        using var client = _clients.CreateClient(nameof(CdsSsoClient));
        using var form = new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code",
            ["client_id"] = _settings.ClientId,
            ["redirect_uri"] = _settings.RedirectUri!.AbsoluteUri,
            ["code"] = code,
            ["code_verifier"] = flow.Verifier
        });
        var startedAt = DateTime.UtcNow;
        using var response = await client.PostAsync(config.TokenEndpoint, form, ct);
        if (IsDenied(response.StatusCode)) return null;
        response.EnsureSuccessStatusCode();
        var tokens = await response.Content.ReadFromJsonAsync<TokenReply>(cancellationToken: ct);
        if (tokens is null || tokens.ExpiresIn <= 0 || string.IsNullOrEmpty(tokens.AccessToken)
            || string.IsNullOrEmpty(tokens.IdToken) || !string.Equals(tokens.TokenType, "Bearer", StringComparison.OrdinalIgnoreCase))
            return null;

        string? subject;
        try
        {
            subject = ValidateIdToken(tokens.IdToken, config.SigningKeys, flow.Nonce);
        }
        catch (SecurityTokenSignatureKeyNotFoundException)
        {
            _metadata.RequestRefresh();
            throw;
        }

        if (subject is null) return null;
        var identity = await GetIdentityAsync(tokens.AccessToken, ct);
        if (identity?.Subject != subject) return null;

        return new(subject, tokens.AccessToken,
            startedAt.AddSeconds(Math.Min(tokens.ExpiresIn, MaxLifetime.TotalSeconds)), identity.PreferredUsername);
    }

    // This one-use lookup never enters the authorization code or token flow.
    internal async Task<string?> CheckBindingTicketAsync(string ticket, CancellationToken ct)
    {
        if (_settings.PreviewBindingScope is null || ticket.Length != 43
            || ticket.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_')) return null;
        using var client = _clients.CreateClient(nameof(CdsSsoClient));
        using var response = await client.PostAsJsonAsync(new Uri(_settings.Issuer!, "/api/hosted-sso/panel/check"), new
        {
            ticket, clientId = _settings.ClientId, redirectUri = _settings.RedirectUri!.AbsoluteUri
        }, ct);
        if (IsDenied(response.StatusCode)) return null;
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<BindingCheck>(cancellationToken: ct);
        return result?.Sub is { Length: > 0 and <= 128 } sub
            && result.ProjectId == _settings.PreviewProjectId ? sub : null;
    }

    private sealed record BindingCheck(string Sub, string ProjectId);

    internal async Task<CdsSsoIdentity?> GetIdentityAsync(string accessToken, CancellationToken ct)
    {
        var config = await _metadata!.GetConfigurationAsync(ct);
        using var client = _clients.CreateClient(nameof(CdsSsoClient));
        using var request = new HttpRequestMessage(HttpMethod.Get, config.UserInfoEndpoint);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        using var response = await client.SendAsync(request, ct);
        if (IsDenied(response.StatusCode)) return null;
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<CdsSsoIdentity>(cancellationToken: ct);
    }

    internal string? ValidateIdToken(string token, IEnumerable<SecurityKey> keys, string nonce)
    {
        var handler = new JwtSecurityTokenHandler { MapInboundClaims = false };
        handler.ValidateToken(token, new TokenValidationParameters
        {
            ValidIssuer = _settings.Issuer!.AbsoluteUri,
            ValidAudience = _settings.ClientId,
            IgnoreTrailingSlashWhenValidatingAudience = false,
            IssuerSigningKeys = keys,
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
            ValidateIssuerSigningKey = true,
            ValidateIssuer = true,
            ValidateAudience = true,
            ValidateLifetime = true,
            RequireSignedTokens = true,
            RequireExpirationTime = true,
            ClockSkew = TimeSpan.FromSeconds(15)
        }, out var validated);
        var jwt = (JwtSecurityToken)validated;
        return jwt.Audiences.SequenceEqual([_settings.ClientId])
            && jwt.Claims.SingleOrDefault(claim => claim.Type == "nonce")?.Value == nonce
            && !string.IsNullOrWhiteSpace(jwt.Subject) ? jwt.Subject : null;
    }

    private static bool IsDenied(HttpStatusCode status) =>
        status is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden;

    private sealed class MetadataRetriever(Uri issuer) : IConfigurationRetriever<OpenIdConnectConfiguration>
    {
        public async Task<OpenIdConnectConfiguration> GetConfigurationAsync(string address, IDocumentRetriever retriever, CancellationToken ct)
        {
            var metadata = JsonSerializer.Deserialize<DiscoveryReply>(await retriever.GetDocumentAsync(address, ct));
            if (metadata is null || metadata.Issuer != issuer.AbsoluteUri || !IsIssuerEndpoint(metadata.Authorize)
                || !IsIssuerEndpoint(metadata.Token) || !IsIssuerEndpoint(metadata.UserInfo) || !IsIssuerEndpoint(metadata.Keys))
                throw new InvalidOperationException("Untrusted CDS OIDC metadata.");

            var config = new OpenIdConnectConfiguration
            {
                Issuer = metadata.Issuer,
                AuthorizationEndpoint = metadata.Authorize,
                TokenEndpoint = metadata.Token,
                UserInfoEndpoint = metadata.UserInfo,
                JwksUri = metadata.Keys
            };
            var jwks = new JsonWebKeySet(await retriever.GetDocumentAsync(metadata.Keys, ct));
            foreach (var key in jwks.GetSigningKeys()) config.SigningKeys.Add(key);
            return config;
        }

        private bool IsIssuerEndpoint([System.Diagnostics.CodeAnalysis.NotNullWhen(true)] string? address) => CdsSsoSettings.TryHttps(address, out var endpoint)
            && endpoint!.Authority == issuer.Authority
            && endpoint.AbsolutePath.StartsWith(issuer.AbsolutePath + "/", StringComparison.Ordinal);
    }

    private sealed record DiscoveryReply(
        [property: JsonPropertyName("issuer")] string? Issuer,
        [property: JsonPropertyName("authorization_endpoint")] string? Authorize,
        [property: JsonPropertyName("token_endpoint")] string? Token,
        [property: JsonPropertyName("userinfo_endpoint")] string? UserInfo,
        [property: JsonPropertyName("jwks_uri")] string? Keys);

    private sealed record TokenReply(
        [property: JsonPropertyName("id_token")] string? IdToken,
        [property: JsonPropertyName("access_token")] string? AccessToken,
        [property: JsonPropertyName("expires_in")] int ExpiresIn,
        [property: JsonPropertyName("token_type")] string? TokenType);
}

internal sealed record CdsSsoFlow(string State, string Nonce, string Verifier, string SessionProof, string ReturnUrl,
    string? BindingUser = null, string? BindingSession = null, bool PanelBinding = false, bool ChooseProjectAccount = false,
    string? GatewayOrigin = null);
internal sealed record CdsSsoAuthorization(string Subject, string AccessToken, DateTime ExpiresAt, string? PreferredUsername = null);
internal sealed record CdsSsoIdentity([property: JsonPropertyName("sub")] string? Subject,
    [property: JsonPropertyName("preferred_username")] string? PreferredUsername = null);
internal sealed record CdsSsoDelegation(string Subject, string LocalAccount, string AccessToken, DateTime ExpiresAt,
    string? BindingSession = null, string? CdsAccountName = null);


internal sealed record CdsSsoBindingProof(string UserId, string SessionKey)
{
    private const string Name = "__Host-map-cds-enterprise-binding";
    private static readonly TimeSpan Validity = TimeSpan.FromMinutes(5);

    internal static void RecordForRequest(HttpRequest request, IDataProtectionProvider protection, CdsSsoSettings settings,
        string userId, string sessionKey)
    {
        if (!settings.IsForRequest(request) || request.Headers.Origin.ToString() != settings.RedirectUri!.GetLeftPart(UriPartial.Authority))
            return;

        var payload = JsonSerializer.Serialize(new CdsSsoBindingProof(userId, sessionKey));
        request.HttpContext.Response.Cookies.Append(Name, Protector(protection, settings).Protect(payload, Validity), new CookieOptions
        {
            Path = "/", HttpOnly = true, Secure = true, SameSite = SameSiteMode.Lax, MaxAge = Validity
        });
    }

    internal static bool Verify(HttpRequest request, IDataProtectionProvider protection, CdsSsoSettings settings,
        string userId, string? sessionKey)
    {
        if (string.IsNullOrEmpty(sessionKey) || !request.Cookies.TryGetValue(Name, out var protectedValue)) return false;
        try
        {
            var proof = JsonSerializer.Deserialize<CdsSsoBindingProof>(Protector(protection, settings).Unprotect(protectedValue));
            return proof is not null && proof.UserId == userId && proof.SessionKey == sessionKey;
        }
        catch (Exception ex) when (ex is CryptographicException or JsonException) { return false; }
    }

    private static ITimeLimitedDataProtector Protector(IDataProtectionProvider protection, CdsSsoSettings settings)
        => protection.CreateProtector("MAP.CdsSso.EnterpriseBinding.v1", settings.Scope).ToTimeLimitedDataProtector();
}
