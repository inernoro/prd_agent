using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;
using PrdAgent.Core.Diagnostics;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

internal sealed record GoogleLoginFlow(string Nonce, string Verifier, string ReturnUrl, string? Account, string? Session);
internal sealed record GoogleLoginIdentity(string Subject, string? MaskedEmail);

/// <summary>MAP only exchanges single-use CDSIdentity tickets. Google secrets and tokens never travel to a branch.</summary>
public sealed class GoogleLoginClient(MapLoginSettings settings, IHttpClientFactory clients, ILogger<GoogleLoginClient> logger,
    TimeProvider? clock = null)
{
    private string Endpoint(string action) => new Uri(settings.Issuer!, "/api/hosted-sso/google/" + action).AbsoluteUri;
    private string Redirect => settings.Origin + MapLoginSettings.GoogleCallback;
    private readonly SemaphoreSlim _refresh = new(1, 1);
    private DateTimeOffset Now => (clock ?? TimeProvider.System).GetUtcNow();
    private sealed record Availability(bool? Enabled, DateTimeOffset Until);
    private volatile Availability _ready = new(null, DateTimeOffset.MinValue);
    private readonly ProcessFaultTracker _probes = new(now: () => (clock ?? TimeProvider.System).GetUtcNow().UtcDateTime);
    internal (long Attempts, int Timeouts) ReadinessStats => (_probes.RequestsWithinWindow(), _probes.CountWithinWindow());

    internal async Task<bool> IsAvailableAsync(DeploymentLoginPolicy policy, CancellationToken ct) =>
        policy.Allows(MapLoginSettings.Google) && await IsConfiguredAsync(policy, ct);

    // 管理页还要列出已接入但未勾选的方式。冷启动超时时，只信本站明确保存的选择。
    internal async Task<bool> IsConfiguredAsync(DeploymentLoginPolicy policy, CancellationToken ct)
    {
        if (!settings.GoogleEnabled) return false;
        var enabled = await CheckCenterAsync(ct);
        return enabled ?? (policy.Page is not null && policy.Allows(MapLoginSettings.Google));
    }

    private async Task<bool?> CheckCenterAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var cached = _ready;
        if (cached.Until > Now) return cached.Enabled;
        await _refresh.WaitAsync(ct);
        try
        {
            if (_ready.Until > Now) return _ready.Enabled;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromMilliseconds(1500));
            using var client = clients.CreateClient(nameof(GoogleLoginClient));
            var url = QueryHelpers.AddQueryString(Endpoint("ready"), new Dictionary<string, string?>
            {
                ["client_id"] = settings.ClientId, ["redirect_uri"] = Redirect
            });
            _probes.RecordRequest();
            using var response = await client.GetAsync(url, timeout.Token);
            response.EnsureSuccessStatusCode();
            var data = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: timeout.Token);
            var enabled = data.ValueKind == JsonValueKind.Object && data.TryGetProperty("enabled", out var value)
                && value.ValueKind == JsonValueKind.True;
            _ready = new(enabled, Now.AddSeconds(30));
            return enabled;
        }
        catch (Exception e) when (e is OperationCanceledException or TimeoutException
            or HttpRequestException { StatusCode: HttpStatusCode.RequestTimeout or HttpStatusCode.GatewayTimeout })
        {
            ct.ThrowIfCancellationRequested();
            // 超时只推迟下一次探测，不能改写中心明确开启或关闭的决定，也不缓存某个请求的部署策略。
            _probes.Record();
            _ready = _ready with { Until = Now.AddSeconds(15) };
            logger.LogWarning("CDSIdentity Google readiness timed out. Last confirmed state: {Enabled}", _ready.Enabled);
            return _ready.Enabled;
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or InvalidOperationException)
        {
            ct.ThrowIfCancellationRequested();
            logger.LogWarning("CDSIdentity Google readiness failed ({Reason})", e.GetBaseException().GetType().Name);
            _ready = new(false, Now.AddSeconds(15));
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
