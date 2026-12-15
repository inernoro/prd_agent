using System.Security.Claims;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.GatewayTransport;

namespace PrdAgent.Api.Authentication;

/// <summary>
/// 区分 MAP 内操作、当前预览网关、独立登录后才能发起的新授权。业务权限仍由各入口校验。
/// </summary>
public static class FederatedConsoleSessionPolicy
{
    public const string SyntheticAuthType = "synthetic-test";

    public static bool IsSynthetic(ClaimsPrincipal user)
        => string.Equals(
            user.FindFirst("authType")?.Value,
            SyntheticAuthType,
            StringComparison.Ordinal);

    internal static bool IsCdsLogin(ClaimsPrincipal user)
        => CdsSsoSessions.IsDelegated(user.FindFirst("sessionKey")?.Value);

    // 更改绑定、对外分享、批准导出和签发独立会话都需要独立登录。
    internal static bool IsIndependentBrowserSession(ClaimsPrincipal user)
        => IsAdminBrowser(user) && !IsCdsLogin(user);

    internal static ApiResponse<object> IndependentLoginRequired() =>
        ApiResponse<object>.Fail("MAP_INDEPENDENT_LOGIN_REQUIRED", "此操作需要直接登录 MAP。请退出 MAP，用 MAP 账号登录后重试。");

    internal static bool CanUseMap(HttpContext http)
        => TryGetBrowserSession(http, DateTime.UtcNow, out _);

    private static bool TryGetBrowserSession(HttpContext http, DateTime now, out CdsSsoSessions.VerifiedLogin? login)
    {
        login = null;
        var user = http.User;
        if (!IsAdminBrowser(user)) return false;
        if (!IsCdsLogin(user)) return true;

        // 只接受本次请求经过服务端在线核验的结果。会话名前缀不能作为授权依据。
        if (user.FindFirst("isRoot")?.Value == "1"
            || http.Features.Get<CdsSsoSessions.VerifiedLogin>() is not { } verified
            || verified.UserId != user.FindFirst("sub")?.Value || verified.ExpiresAt <= now) return false;
        login = verified;
        return true;
    }

    // 仅本预览的模型网关允许受限跳转。
    internal static bool TryGetGatewayAccess(HttpContext http, string? preview, DateTime now, out MapPreviewGrant? grant)
    {
        grant = null;
        if (!TryGetBrowserSession(http, now, out var login)) return false;
        if (login is null) return true;
        if (string.IsNullOrWhiteSpace(preview)) return false;

        grant = new MapPreviewGrant(login.Id, preview, login.ExpiresAt);
        return true;
    }

    private static bool IsAdminBrowser(ClaimsPrincipal user)
        => user.Identity?.IsAuthenticated == true
           && string.IsNullOrWhiteSpace(user.FindFirst("authType")?.Value)
           && string.Equals(user.FindFirst("clientType")?.Value, "admin", StringComparison.Ordinal)
           && !string.IsNullOrWhiteSpace(user.FindFirst("sessionKey")?.Value);
}
