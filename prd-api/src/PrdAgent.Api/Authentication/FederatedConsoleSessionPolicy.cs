using System.Security.Claims;
using PrdAgent.Api.Services;
using PrdAgent.GatewayTransport;

namespace PrdAgent.Api.Authentication;

/// <summary>
/// 外部控制台只能继承真人管理后台会话。合成测试会话即使绑定管理员账号，
/// 也不得换取生命周期更长的跨系统票据或会话。
/// </summary>
public static class FederatedConsoleSessionPolicy
{
    public const string SyntheticAuthType = "synthetic-test";

    public static bool IsSynthetic(ClaimsPrincipal user)
        => string.Equals(
            user.FindFirst("authType")?.Value,
            SyntheticAuthType,
            StringComparison.Ordinal);

    public static bool IsEligibleBrowserSession(ClaimsPrincipal user)
        => IsAdminBrowser(user) && !CdsSsoSessions.IsDelegated(user.FindFirst("sessionKey")?.Value);

    // 仅本预览的模型网关允许受限跳转。绑定、分享、外部控制台仍使用上面的独立登录判据。
    internal static bool TryGetGatewayAccess(HttpContext http, string? preview, DateTime now, out MapPreviewGrant? grant)
    {
        grant = null;
        var user = http.User;
        if (IsEligibleBrowserSession(user)) return true;
        if (!IsAdminBrowser(user) || user.Identity?.IsAuthenticated != true || preview is null
            || user.FindFirst("isRoot")?.Value == "1"
            || http.Features.Get<CdsSsoSessions.VerifiedLogin>() is not { } login
            || login.UserId != user.FindFirst("sub")?.Value || login.ExpiresAt <= now) return false;

        grant = new MapPreviewGrant(login.Id, preview, login.ExpiresAt);
        return true;
    }

    // Only for the signed-in account's read-only panel. Never use this to issue a ticket or start a link.
    internal static bool CanReadBindingPanel(ClaimsPrincipal user) => IsAdminBrowser(user);

    private static bool IsAdminBrowser(ClaimsPrincipal user)
        => !IsSynthetic(user)
           && string.IsNullOrWhiteSpace(user.FindFirst("authType")?.Value)
           && string.Equals(user.FindFirst("clientType")?.Value, "admin", StringComparison.Ordinal)
           && !string.IsNullOrWhiteSpace(user.FindFirst("sessionKey")?.Value);
}
