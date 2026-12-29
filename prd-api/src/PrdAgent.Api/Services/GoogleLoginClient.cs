using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;

namespace PrdAgent.Api.Services;

internal sealed record GoogleLoginFlow(string Nonce, string Verifier, string ReturnUrl, string? Account, string? Session);
internal sealed record GoogleLoginIdentity(string Subject, string? MaskedEmail);

/// <summary>MAP only exchanges single-use CDSIdentity tickets. Google secrets and tokens never travel to a branch.</summary>
public sealed class GoogleLoginClient(MapLoginSettings settings, IHttpClientFactory clients, ILogger<GoogleLoginClient> logger)
{
    private string Endpoint(string action) => new Uri(settings.Issuer!, "/api/hosted-sso/google/" + action).AbsoluteUri;
    private string Redirect => settings.Origin + MapLoginSettings.GoogleCallback;
    private readonly SemaphoreSlim _refresh = new(1, 1);
    private sealed record Availability(bool Enabled, DateTime Until);
    private volatile Availability _ready = new(false, DateTime.MinValue);

    internal async Task<bool> IsAvailableAsync(CancellationToken ct)
    {
        if (!settings.GoogleEnabled) return false;
        var cached = _ready;
        if (cached.Until > DateTime.UtcNow) return cached.Enabled;
        await _refresh.WaitAsync(ct);
        try
        {
            if (_ready.Until > DateTime.UtcNow) return _ready.Enabled;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromMilliseconds(1500));
            using var client = clients.CreateClient(nameof(GoogleLoginClient));
            var url = QueryHelpers.AddQueryString(Endpoint("ready"), new Dictionary<string, string?>
            {
                ["client_id"] = settings.ClientId, ["redirect_uri"] = Redirect
            });
            using var response = await client.GetAsync(url, timeout.Token);
            response.EnsureSuccessStatusCode();
            var data = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: timeout.Token);
            var enabled = data.ValueKind == JsonValueKind.Object && data.TryGetProperty("enabled", out var value)
                && value.ValueKind == JsonValueKind.True;
            _ready = new(enabled, DateTime.UtcNow.AddSeconds(30));
            return enabled;
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or InvalidOperationException
            || e is OperationCanceledException && !ct.IsCancellationRequested)
        {
            logger.LogWarning("CDSIdentity Google readiness failed ({Reason})", e.GetBaseException().GetType().Name);
            _ready = new(false, DateTime.UtcNow.AddSeconds(15));
            return false;
        }
        finally { _refresh.Release(); }
    }

    internal string AuthorizationUrl(string state, GoogleLoginFlow flow) =>
        QueryHelpers.AddQueryString(Endpoint("authorize"), new Dictionary<string, string?>
        {
            ["client_id"] = settings.ClientId, ["redirect_uri"] = Redirect, ["state"] = state, ["nonce"] = flow.Nonce,
            ["code_challenge"] = WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(flow.Verifier))),
            ["code_challenge_method"] = "S256"
        });

    private sealed record Ticket(string? Sub, string? Nonce, string? MaskedEmail);

    internal async Task<GoogleLoginIdentity?> RedeemAsync(string code, GoogleLoginFlow flow, CancellationToken ct)
    {
        using var client = clients.CreateClient(nameof(GoogleLoginClient));
        using var response = await client.PostAsJsonAsync(Endpoint("exchange"), new
        {
            client_id = settings.ClientId, redirect_uri = Redirect, code, code_verifier = flow.Verifier
        }, ct);
        if (response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) return null;
        response.EnsureSuccessStatusCode();
        var ticket = await response.Content.ReadFromJsonAsync<Ticket>(cancellationToken: ct);
        if (ticket?.Sub is not { Length: 43 } subject || subject.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_')
            || ticket.Nonce != flow.Nonce || ticket.MaskedEmail?.Length > 256) return null;
        return new(subject, ticket.MaskedEmail);
    }
}
