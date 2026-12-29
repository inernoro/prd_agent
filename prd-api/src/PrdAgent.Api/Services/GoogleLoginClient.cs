using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Tokens;

namespace PrdAgent.Api.Services;

internal sealed record GoogleLoginFlow(string Nonce, string Verifier, string ReturnUrl, string? Account, string? Session);
internal sealed record GoogleLoginIdentity(string Subject, string? MaskedEmail);

public sealed class GoogleLoginClient(MapLoginSettings settings, IHttpClientFactory clients)
{
    internal const string Issuer = "https://accounts.google.com";
    private const string CertificateUrl = "https://www.googleapis.com/oauth2/v3/certs";
    private readonly ConfigurationManager<JsonWebKeySet> _keys = new(CertificateUrl, new KeyRetriever(),
        new HttpDocumentRetriever(clients.CreateClient(nameof(GoogleLoginClient))));
    private string Redirect => settings.Origin + MapLoginSettings.GoogleCallback;

    private sealed class KeyRetriever : IConfigurationRetriever<JsonWebKeySet>
    {
        public async Task<JsonWebKeySet> GetConfigurationAsync(string address, IDocumentRetriever retriever, CancellationToken ct)
            => new(await retriever.GetDocumentAsync(address, ct));
    }

    internal string AuthorizationUrl(string state, GoogleLoginFlow flow) =>
        QueryHelpers.AddQueryString(Issuer + "/o/oauth2/v2/auth", new Dictionary<string, string?>
        {
            ["client_id"] = settings.ClientId, ["redirect_uri"] = Redirect, ["response_type"] = "code",
            ["scope"] = "openid email", ["prompt"] = "select_account", ["state"] = state, ["nonce"] = flow.Nonce,
            ["code_challenge"] = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(flow.Verifier))),
            ["code_challenge_method"] = "S256"
        });

    internal async Task<GoogleLoginIdentity?> RedeemAsync(string code, GoogleLoginFlow flow, CancellationToken ct)
    {
        using var client = clients.CreateClient(nameof(GoogleLoginClient));
        using var form = new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code", ["code"] = code, ["code_verifier"] = flow.Verifier,
            ["client_id"] = settings.ClientId!, ["client_secret"] = settings.ClientSecret!, ["redirect_uri"] = Redirect
        });
        using var response = await client.PostAsync("https://oauth2.googleapis.com/token", form, ct);
        if (response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized) return null;
        response.EnsureSuccessStatusCode();
        var tokens = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: ct);
        if (!tokens.TryGetProperty("id_token", out var value) || value.ValueKind != JsonValueKind.String
            || value.GetString() is not { Length: > 0 and <= 16384 } idToken) return null;
        var keys = await _keys.GetConfigurationAsync(ct);
        try { return Validate(idToken, keys.GetSigningKeys(), flow.Nonce); }
        catch (SecurityTokenSignatureKeyNotFoundException) { _keys.RequestRefresh(); throw; }
    }

    internal GoogleLoginIdentity? Validate(string token, IEnumerable<SecurityKey> keys, string nonce)
    {
        var handler = new JwtSecurityTokenHandler { MapInboundClaims = false };
        handler.ValidateToken(token, new TokenValidationParameters
        {
            ValidIssuers = [Issuer, "accounts.google.com"], ValidAudience = settings.ClientId,
            IgnoreTrailingSlashWhenValidatingAudience = false, IssuerSigningKeys = keys,
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256], ValidateIssuerSigningKey = true,
            ValidateIssuer = true, ValidateAudience = true, ValidateLifetime = true,
            RequireSignedTokens = true, RequireExpirationTime = true, ClockSkew = TimeSpan.FromSeconds(15)
        }, out var validated);
        var jwt = (JwtSecurityToken)validated;
        if (!jwt.Audiences.SequenceEqual([settings.ClientId]) || jwt.Payload.GetValueOrDefault("nonce") as string != nonce
            || (jwt.Payload.TryGetValue("azp", out var party) && party as string != settings.ClientId)
            || jwt.Payload.GetValueOrDefault("sub") is not string subject || subject.Length is 0 or > 255
            || subject.Any(c => c is < '!' or > '~')) return null;

        // Google sub is stable. Email is optional display information, never a lookup or provisioning key.
        string? mask = null;
        if (jwt.Payload.GetValueOrDefault("email_verified") is true or "true"
            && jwt.Payload.GetValueOrDefault("email") is string email && email.Length <= 254
            && email.IndexOf('@') is var at && at > 0 && at == email.LastIndexOf('@') && at < email.Length - 1)
            mask = email[0] + "***" + email[at..];
        return new(subject, mask);
    }
}
