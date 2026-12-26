using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Deployment;

namespace PrdAgent.Api.Controllers;

public sealed partial class CdsSsoController
{
    private const string GatewayFlowCookie = "__Host-map-cds-gateway-flow";

    // Only CDS's explicit entrypoint pair for this preview can participate.
    // Never derive the receiving host from returnTo, Origin, or a sibling slug.
    private string? GatewayOrigin()
    {
        if (!settings.IsForRequest(Request) || settings.PreviewProjectId is null
            || settings.PreviewProjectId != config["CDS_PROJECT_ID"]
            || settings.RedirectUri!.GetLeftPart(UriPartial.Authority) != config[PlatformEntrypoints.PreviewUrlKey]?.TrimEnd('/')
            || !CdsSsoSettings.TryHttps(config[PlatformEntrypoints.ConsoleUrlKey], out var console)
            || console!.AbsolutePath != "/" || console.IdnHost == settings.RedirectUri.IdnHost
            || console.IdnHost == settings.Issuer!.IdnHost) return null;
        return console.GetLeftPart(UriPartial.Authority);
    }

    // The CDS session endpoint only trusts the registered MAP origin. This
    // frame can report a display hint to its paired console, never credentials.
    [AllowAnonymous]
    [HttpGet("gateway/status")]
    public IActionResult GatewayStatus()
    {
        if (GatewayOrigin() is not { } origin) return NotFound();
        var authority = settings.Issuer!.GetLeftPart(UriPartial.Authority);
        var nonce = RandomProof();
        Response.Headers["Referrer-Policy"] = "no-referrer";
        Response.Headers["Content-Security-Policy"] = $"default-src 'none'; script-src 'nonce-{nonce}'; "
            + $"connect-src {authority}; frame-ancestors {origin}; base-uri 'none'; form-action 'none'";
        return Content($$"""
            <!doctype html><meta charset="utf-8"><script nonce="{{nonce}}">
            if (parent !== window) {
              const report = status => parent.postMessage({type:'map.gateway.cds',status},{{JsonSerializer.Serialize(origin)}});
              fetch({{JsonSerializer.Serialize(authority + "/api/hosted-sso/panel/session?bindingCheck=live")}}, {
                credentials:'include', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(6000)
              }).then(r => r.ok ? r.json() : null).then(s => {
                if (s?.ready === true && !s.unsupported && s.binding === 'linked' && s.loginPath === '/api/v1/auth/cds/start')
                  report('linked');
                else if (s?.ready === true && s.binding === 'unbound') report('unbound');
                else if (s?.ready === false && !s.unsupported && !s.binding)
                  report(s.switchAccount === true ? 'switch-account' : 'signed-out');
                else report('unavailable');
              }).catch(() => report('unavailable'));
            }
            </script>
            """, "text/html");
    }

    [AllowAnonymous]
    [HttpPost("gateway/start")]
    [Consumes("application/x-www-form-urlencoded")]
    [RequestSizeLimit(4096)]
    public async Task<IActionResult> StartGateway([FromForm] string? returnTo, CancellationToken ct)
    {
        if (GatewayOrigin() is not { } origin) return NotFound();
        if (!string.Equals(Request.Headers.Origin.ToString(), origin, StringComparison.Ordinal))
            return StatusCode(StatusCodes.Status403Forbidden);

        Response.Headers["Referrer-Policy"] = "no-referrer";
        var flow = new CdsSsoFlow("gw-" + RandomProof(), RandomProof(), RandomProof(), RandomProof(),
            GatewayDestination(returnTo), GatewayOrigin: origin);
        try
        {
            var url = await client.AuthorizationUrlAsync(flow, false, ct, useCurrentAccount: true);
            SaveFlow(flow, GatewayFlowCookie);
            return Redirect(url);
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS gateway sign-in unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return GatewayError(origin, "unavailable", flow.ReturnUrl);
        }
    }

    internal static string GatewayDestination(string? value)
    {
        var path = SafeReturnUrl(value);
        var route = path.Split('?', 2)[0];
        if (path.Length > 512 || route.Contains('%') || route.Split('/').Any(seg => seg is "." or "..")
            || route.Split('/').Skip(1).FirstOrDefault() is "auth" or "api" or "gw" or "login" or "logout" or "llmgw")
            return "/";
        return path;
    }

    private RedirectResult GatewayError(string origin, string status, string? returnTo = null)
    {
        var target = QueryHelpers.AddQueryString(origin + "/login", "cdsSso", status);
        var destination = GatewayDestination(returnTo);
        return Redirect(destination == "/" ? target : QueryHelpers.AddQueryString(target, "returnTo", destination));
    }

    private async Task<IActionResult> FinishGatewayAsync(CdsSsoFlow flow, CdsSsoAuthorization authorization,
        User user, string origin, CancellationToken ct)
    {
        var scope = MapPreviewGrant.Scope(settings.PreviewProjectId, config[PlatformEntrypoints.PreviewUrlKey]);
        var permissions = HttpContext.RequestServices.GetRequiredService<IAdminPermissionService>();
        if (scope is null || !LlmGatewayConsoleAccessPolicy.CanEnter(user,
            await permissions.GetEffectivePermissionsAsync(user.UserId, false, ct)))
            return GatewayError(origin, "forbidden", flow.ReturnUrl);

        var version = await localSessions.GetTokenVersionAsync(user.UserId, "admin", ct);
        var now = DateTime.UtcNow;
        var minutes = Math.Min((int)(authorization.ExpiresAt - now).TotalMinutes, GatewayAccessLimitMinutes());
        if (version < 1 || minutes < 1) return GatewayError(origin, "expired", flow.ReturnUrl);

        // Keep the same revocable source session as MAP -> Gateway, without
        // issuing a MAP browser access token, refresh token or ready cookie.
        var key = CdsSsoSessions.SessionKey(flow.SessionProof);
        var delegation = new CdsSsoDelegation(authorization.Subject, user.UserId, authorization.AccessToken, authorization.ExpiresAt);
        if (!await sessions.AddAsync(key, delegation, ct) || await sessions.RedeemAsync(key, ct) is null)
            return GatewayError(origin, "expired", flow.ReturnUrl);
        var role = user.Role.ToString();
        var verified = await sessions.VerifyCurrentAsync(key, user.UserId, role, now.AddMinutes(minutes), ct);
        if (verified is null) return GatewayError(origin, "denied", flow.ReturnUrl);
        var grant = new MapPreviewGrant(verified.Id, scope, verified.ExpiresAt);
        var data = HttpContext.RequestServices.GetRequiredService<LlmGatewayDataContext>();
        var (code, _) = await LlmGatewaySsoController.IssueAsync(data.Database, user, false, grant,
            sessions.ProtectGatewayCheck(verified, role, version), ct);
        var target = QueryHelpers.AddQueryString(origin + "/auth/map?via=cds", "returnTo", flow.ReturnUrl);
        return Redirect(target + "#code=" + code);
    }

    internal int GatewayAccessLimitMinutes()
    {
        var maxDays = (int)CdsSsoClient.MaxLifetime.TotalDays;
        var configuredDays = config.GetValue<int>("LlmGwJwt:LifetimeDays", maxDays);
        var days = configuredDays <= 0 ? maxDays : Math.Clamp(configuredDays, 1, maxDays);
        var minutes = days * 24 * 60;
        var mapSsoMinutes = config.GetValue<int>("LlmGwJwt:MapSsoLifetimeMinutes", 0);
        return mapSsoMinutes > 0 ? Math.Min(minutes, mapSsoMinutes) : minutes;
    }
}
