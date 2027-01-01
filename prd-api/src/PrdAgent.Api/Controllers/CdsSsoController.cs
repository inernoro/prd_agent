using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.IdentityModel.Tokens;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.GatewayTransport;

namespace PrdAgent.Api.Controllers;

[ApiController]
[ResponseCache(Location = ResponseCacheLocation.None, NoStore = true)]
[Route(CdsSsoSettings.AuthPath)]
public sealed partial class CdsSsoController(
    CdsSsoSettings settings, CdsSsoClient client, CdsSsoSessions sessions, IDataProtectionProvider protection,
    IUserService users, IJwtService jwt, IAuthSessionService localSessions, IConfiguration config,
    ILogger<CdsSsoController> logger, IDeploymentLoginPolicies policies) : ControllerBase, IAsyncActionFilter
{
    // MAP、配对网关和项目状态查询都走这个控制器。每次请求重查，覆盖授权期间的变更。
    // 已有会话的检查、取消待绑定操作仍由各自原有的身份检查处理。
    async Task IAsyncActionFilter.OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (context.ActionDescriptor is ControllerActionDescriptor action
            && action.MethodInfo.Name is nameof(CheckGateway) or nameof(CancelBinding))
        {
            await next();
            return;
        }
        if (!settings.IsForRequest(Request) ||
            !(await policies.ReadAsync(HttpContext.RequestAborted)).Allows(DeploymentLoginPolicies.Cds))
        {
            context.Result = NotFound();
            return;
        }
        await next();
    }

    private const string FlowCookie = "__Host-map-cds-flow";
    private const string ReadyCookie = "__Host-map-cds-ready";

    [AllowAnonymous]
    [HttpPost(MapPreviewGrant.CheckPath)]
    [RequestSizeLimit(4096)]
    public async Task<IActionResult> CheckGateway([FromBody] string proof,
        [FromServices] IAdminPermissionService permissions, CancellationToken ct)
    {
        if (!settings.IsForRequest(Request) || string.IsNullOrEmpty(proof))
            return Unauthorized();
        try
        {
            if (!await sessions.VerifyGatewayAsync(proof, localSessions, permissions, ct))
                return Unauthorized();
            return NoContent();
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS gateway session check unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return LoginUnavailable();
        }
    }
    private const string AccountChoiceCookie = "__Host-map-cds-account-choice";
    private const string BindingReadyCookie = "__Host-map-cds-binding";
    private const string ProjectCheckCookie = "__Host-map-cds-project-check";
    private const string AccountSettings = "/settings?tab=account";
    private static readonly TimeSpan FlowLifetime = TimeSpan.FromMinutes(5);
    private readonly ITimeLimitedDataProtector _flowProtector = protection.CreateProtector("MAP.CdsSso.Flow.v1", settings.Scope).ToTimeLimitedDataProtector();

    [AllowAnonymous]
    [HttpGet("start")]
    public async Task<IActionResult> Start(string? returnUrl, bool switchAccount, CancellationToken ct, bool useCurrentAccount = false,
        bool chooseProjectAccount = false)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        Response.Headers["Referrer-Policy"] = "no-referrer";
        var local = SafeReturnUrl(returnUrl);
        var flow = new CdsSsoFlow(RandomProof(), RandomProof(), RandomProof(), RandomProof(), local,
            ChooseProjectAccount: chooseProjectAccount);
        try
        {
            var authorizeUrl = await client.AuthorizationUrlAsync(flow, switchAccount, ct, useCurrentAccount);
            Response.Cookies.Delete(ReadyCookie, Cookie());
            Response.Cookies.Delete(AccountChoiceCookie, Cookie());
            SaveFlow(flow);
            return Redirect(authorizeUrl);
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS SSO authorization unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return Back("unavailable", local);
        }
    }

    [AllowAnonymous]
    [HttpGet("status/start")]
    public IActionResult StartProjectCheck(string? returnUrl, bool autoLogin = false)
    {
        if (!settings.IsProjectClient || !settings.IsForRequest(Request)) return NotFound();
        Response.Headers.CacheControl = "no-store";
        Response.Headers["Referrer-Policy"] = "no-referrer";
        var check = new ProjectCheck(RandomProof(), SafeReturnUrl(returnUrl), autoLogin);
        Response.Cookies.Append(ProjectCheckCookie, _flowProtector.Protect(JsonSerializer.Serialize(check), FlowLifetime), Cookie(FlowLifetime));
        return Redirect(QueryHelpers.AddQueryString(settings.ProjectCheckUrl("session"), "state", check.State));
    }

    [AllowAnonymous]
    [HttpGet("callback/status")]
    public IActionResult CompleteProjectCheck(string? state, string? ready)
    {
        if (!settings.IsProjectClient || !settings.IsForRequest(Request)) return NotFound();
        Response.Headers.CacheControl = "no-store";
        Response.Headers["Referrer-Policy"] = "no-referrer";
        ProjectCheck? check = null;
        if (Request.Cookies.TryGetValue(ProjectCheckCookie, out var encrypted))
        {
            try { check = JsonSerializer.Deserialize<ProjectCheck>(_flowProtector.Unprotect(encrypted)); }
            catch (CryptographicException) { }
            catch (JsonException) { }
        }
        if (check is null || !string.Equals(check.State, state, StringComparison.Ordinal))
            return LocalRedirect("/login?cdsChecked=1");
        Response.Cookies.Delete(ProjectCheckCookie, Cookie());
        // Readiness only starts the usual OIDC flow. The callback must still verify the live binding.
        if (check.AutoLogin && ready == "1")
            return LocalRedirect(QueryHelpers.AddQueryString(CdsSsoSettings.AuthPath + "/start",
                new Dictionary<string, string?> { ["returnUrl"] = check.ReturnUrl, ["useCurrentAccount"] = "true" }));
        if (ready == "1") Response.Cookies.Append(CdsSsoSettings.ReadyCookie, "1", Cookie(TimeSpan.FromSeconds(30)));
        else Response.Cookies.Delete(CdsSsoSettings.ReadyCookie, Cookie());
        return LocalRedirect(QueryHelpers.AddQueryString("/login",
            new Dictionary<string, string?> { ["returnUrl"] = check.ReturnUrl, ["cdsChecked"] = "1" }));
    }

    private sealed record ProjectCheck(string State, string ReturnUrl, bool AutoLogin = false);

    public sealed record BindingCheckRequest(string? Ticket);

    [AllowAnonymous]
    [HttpPost("binding/status")]
    [RequestSizeLimit(1024)]
    public async Task<IActionResult> CheckBinding([FromBody] BindingCheckRequest request, CancellationToken ct)
    {
        if (settings.PreviewBindingScope is null || !settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin() || request.Ticket is not { Length: 43 }) return Forbid();
        try
        {
            var subject = await client.CheckBindingTicketAsync(request.Ticket, ct);
            if (subject is null) return Unauthorized();
            var linked = await sessions.BoundAccountsAsync(subject, ct);
            foreach (var id in linked)
                if (await sessions.FindLoginUserAsync(id, ct) is not null) return Ok(new { state = "linked" });
            return Ok(new { state = linked.Count == 0 ? "unbound" : "denied" });
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS binding check unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return BindingUnavailable();
        }
    }

    [Authorize]
    [HttpGet("binding")]
    public async Task<IActionResult> Binding(CancellationToken ct, bool panel = false)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        var userId = this.GetRequiredUserId();
        var independent = FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User);
        // A CDS login has already passed the live binding check in JWT validation.
        // Show its existing link, but require a fresh independent login before any change.
        var local = (panel ? FederatedConsoleSessionPolicy.CanUseMap(HttpContext) : independent)
            ? await sessions.FindLoginUserAsync(userId, ct) : null;
        var linked = local is not null && await sessions.HasBindingAsync(userId, ct);
        var eligible = local is not null && (independent || linked);
        var verification = panel
            ? independent && HasFreshIdentityProof(userId) ? "recent" : "reauth"
            : !settings.IsProjectClient ? "password" : HasFreshIdentityProof(userId) ? "enterprise" : "enterprise_required";
        return Ok(ApiResponse<object>.Ok(new { eligible, linked, verification, account = panel && eligible ? local?.Username : null }));
    }

    [Authorize]
    [HttpPost("binding/start")]
    public async Task<IActionResult> StartBinding([FromBody] BindingRequest request, [FromServices] ILoginAttemptService attempts, CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin() || !FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)) return Forbid();
        var local = await sessions.FindLoginUserAsync(this.GetRequiredUserId(), ct);
        if (local is null) return Forbid();
        var panelBinding = request.PanelReturnUrl is not null;
        if (panelBinding || settings.IsProjectClient)
        {
            if (!HasFreshIdentityProof(local.UserId))
                return StatusCode(403, ApiResponse<object>.Fail("CDS_BINDING_REAUTH",
                    settings.IsProjectClient ? "请重新使用 MAP 企业单点登录验证账号。" : "请重新登录 MAP 验证当前账号。"));
        }
        else
        {
            if (string.IsNullOrEmpty(request.Password) || request.Password.Length > 256)
                return BadRequest(ApiResponse<object>.Fail("CDS_BINDING_PASSWORD", "请输入当前 MAP 密码。"));
            if (await attempts.IsLockedAsync(local.Username))
                return StatusCode(429, ApiResponse<object>.Fail("CDS_BINDING_LOCKED", "密码验证次数过多，请稍后重试。"));

            var verified = await users.ValidateCredentialsAsync(local.Username, request.Password);
            if (verified?.UserId != local.UserId)
            {
                await attempts.RecordFailedAttemptAsync(local.Username);
                return BadRequest(ApiResponse<object>.Fail("CDS_BINDING_PASSWORD", "MAP 密码不正确，请重试。"));
            }
            await attempts.ResetAttemptsAsync(local.Username);
        }

        var returnUrl = panelBinding ? SafeReturnUrl(request.PanelReturnUrl) : AccountSettings;
        if (QueryHelpers.ParseQuery(new Uri(new Uri("https://return.invalid"), returnUrl).Query).ContainsKey("cdsPanelBinding"))
            returnUrl = "/";
        var flow = new CdsSsoFlow(RandomProof(), RandomProof(), RandomProof(), RandomProof(), returnUrl,
            local.UserId, User.FindFirst("sessionKey")!.Value, PanelBinding: panelBinding);
        try
        {
            var url = await client.AuthorizationUrlAsync(flow, switchAccount: !panelBinding, ct: ct, useCurrentAccount: panelBinding);
            Response.Cookies.Delete(BindingReadyCookie, Cookie());
            SaveFlow(flow);
            return Ok(ApiResponse<object>.Ok(new { url }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS account binding start unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return BindingUnavailable();
        }
    }

    [AllowAnonymous]
    [HttpGet("callback")]
    public async Task<IActionResult> Callback(string? state, string? code, string? error, CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        Response.Headers["Referrer-Policy"] = "no-referrer";
        var gateway = state is { Length: 46 } && state.StartsWith("gw-", StringComparison.Ordinal);
        var cookie = gateway ? GatewayFlowCookie : FlowCookie;
        var flow = ReadFlow(cookie);
        var origin = gateway ? GatewayOrigin() : null;
        if (gateway && origin is null) return NotFound();
        if (flow is null || flow.State != state || flow.GatewayOrigin != origin)
            return gateway ? GatewayError(origin!, "expired") : Back("expired", "/");

        Response.Cookies.Delete(cookie, Cookie());
        IActionResult Result(string status) => origin is not null ? GatewayError(origin, status, flow.ReturnUrl)
            : flow.BindingUser is null
            ? Back(status, flow.ReturnUrl)
            : LocalRedirect(QueryHelpers.AddQueryString(flow.ReturnUrl, flow.PanelBinding ? "cdsPanelBinding" : "cdsBinding", status));

        if (error == "access_denied") return Result("cancelled");
        if (error is not null || string.IsNullOrEmpty(code) || code.Length > 4096) return Result("denied");

        try
        {
            var authorization = await client.RedeemAsync(code, flow, ct);
            if (authorization is null) return Result("denied");
            if (flow.PanelBinding && (string.IsNullOrWhiteSpace(authorization.PreferredUsername)
                || authorization.PreferredUsername.Length > 120 || authorization.PreferredUsername.Any(char.IsControl)))
                return Result("unavailable");
            var (local, choose) = flow.BindingUser is null
                ? await sessions.ResolveLoginAsync(authorization.Subject, ct)
                : (flow.BindingUser, false);
            if (local is null) return Result("unbound");
            var localUser = await sessions.FindLoginUserAsync(local, ct);
            if (origin is not null)
            {
                if (choose) return Result("choose");
                if (localUser is null || flow.BindingUser is not null) return Result("denied");
                return await FinishGatewayAsync(flow, authorization, localUser, origin, ct);
            }
            if (flow.BindingUser is null && (choose || flow.ChooseProjectAccount || localUser is null))
            {
                var candidates = await sessions.BoundLoginUsersAsync(authorization.Subject, ct);
                // If the saved account can no longer sign in, let the user confirm a different identity.
                if (candidates.Count > 0)
                {
                    var choice = new CdsSsoDelegation(authorization.Subject, "", authorization.AccessToken, authorization.ExpiresAt);
                    if (!await sessions.AddAsync(CdsSsoSessions.SessionKey(flow.SessionProof), choice, ct)) return Result("expired");
                    Response.Cookies.Append(AccountChoiceCookie, flow.SessionProof, Cookie(CdsSsoSessions.RedeemLifetime));
                    return Result("choose");
                }
            }
            if (localUser is null) return Result("denied");

            var delegation = new CdsSsoDelegation(authorization.Subject, local, authorization.AccessToken,
                authorization.ExpiresAt, flow.BindingSession, flow.PanelBinding ? authorization.PreferredUsername : null);
            if (!await sessions.AddAsync(CdsSsoSessions.SessionKey(flow.SessionProof), delegation, ct))
                return Result("expired");

            var readyCookie = flow.BindingUser is null ? ReadyCookie : BindingReadyCookie;
            Response.Cookies.Append(readyCookie, flow.SessionProof, Cookie(CdsSsoSessions.RedeemLifetime));
            return Result("complete");
        }
        catch (SecurityTokenException)
        {
            logger.LogWarning("CDS SSO rejected an invalid ID token");
            return Result("denied");
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS SSO callback unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return Result("unavailable");
        }
    }

    [Authorize]
    [HttpGet("binding/confirmation")]
    public async Task<IActionResult> BindingConfirmation(CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)) return Forbid();
        var key = ReadPendingBindingKey();
        if (key is null) return InvalidBinding();
        try
        {
            var binding = await sessions.ReadPendingAsync(key, ct);
            if (binding is null || !BindingMatchesCurrentSession(binding) || string.IsNullOrEmpty(binding.CdsAccountName)
                || await sessions.FindLoginUserAsync(binding.LocalAccount, ct) is not { } local)
                return InvalidBinding();
            return Ok(ApiResponse<object>.Ok(new { account = local.Username, cdsAccount = binding.CdsAccountName }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS account binding confirmation unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return BindingUnavailable();
        }
    }

    [Authorize]
    [HttpPost("binding/cancel")]
    public async Task<IActionResult> CancelBinding(CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin() || !FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)) return Forbid();
        var key = ReadPendingBindingKey();
        Response.Cookies.Delete(BindingReadyCookie, Cookie());
        if (key is not null && await sessions.ReadPendingAsync(key, ct) is { } binding && BindingMatchesCurrentSession(binding))
            await sessions.RedeemAsync(key, ct);
        return Ok(ApiResponse<object>.Ok(new { cancelled = true }));
    }

    private string? ReadPendingBindingKey() =>
        Request.Cookies.TryGetValue(BindingReadyCookie, out var proof) && proof.Length == 43 ? CdsSsoSessions.SessionKey(proof) : null;

    private bool BindingMatchesCurrentSession(CdsSsoDelegation binding)
        => binding.BindingSession == User.FindFirst("sessionKey")?.Value && binding.LocalAccount == this.GetRequiredUserId();

    [Authorize]
    [HttpPost("binding/complete")]
    public async Task<IActionResult> CompleteBinding(CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin() || !FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)) return Forbid();
        var key = ReadPendingBindingKey();
        if (key is null) return InvalidBinding();

        Response.Cookies.Delete(BindingReadyCookie, Cookie());
        try
        {
            var delegation = await sessions.RedeemAsync(key, ct);
            if (delegation is null || !BindingMatchesCurrentSession(delegation)
                || await sessions.FindLoginUserAsync(delegation.LocalAccount, ct) is null)
                return InvalidBinding();

            var binding = await sessions.BindAsync(delegation, ct);
            if (binding == CdsSsoSessions.BindingResult.AuthorizationExpired) return InvalidBinding();
            if (binding == CdsSsoSessions.BindingResult.AccountConflict)
                return Conflict(ApiResponse<object>.Fail("CDS_BINDING_DENIED", "无法绑定此 CDS 账号，请选择其他账号后重试。"));
            logger.LogInformation("MAP user {UserId} linked a CDS account", delegation.LocalAccount);
            return Ok(ApiResponse<object>.Ok(new { linked = true }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS account binding completion unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return BindingUnavailable();
        }
    }

    [AllowAnonymous]
    [HttpGet("accounts")]
    public async Task<IActionResult> Accounts(CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        var key = ReadAccountChoiceKey();
        if (key is null) return InvalidLogin();
        try
        {
            var choice = await sessions.ReadPendingAsync(key, ct);
            if (choice is not { LocalAccount: "", BindingSession: null } || !await sessions.HasValidAuthorizationAsync(choice, ct))
                return InvalidLogin();

            var users = await sessions.BoundLoginUsersAsync(choice.Subject, ct);
            if (users.Count == 0) return InvalidLogin();
            var accounts = users.Select(user => new ProjectAccountOption(user.UserId, user.Username, user.DisplayName)).ToArray();
            return Ok(ApiResponse<object>.Ok(new { accounts }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS account choices unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return LoginUnavailable();
        }
    }

    [AllowAnonymous]
    [HttpPost("accounts/select")]
    public async Task<IActionResult> SelectAccount([FromBody] SelectAccountRequest request, CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin()) return Forbid();
        var key = ReadAccountChoiceKey();
        if (key is null || request.AccountId is not { Length: > 0 and <= 256 }) return InvalidLogin();

        Response.Cookies.Delete(AccountChoiceCookie, Cookie());
        try
        {
            var choice = await sessions.RedeemAsync(key, ct);
            if (choice is not { LocalAccount: "", BindingSession: null }) return InvalidLogin();
            var delegation = choice with { LocalAccount = request.AccountId };
            if (await sessions.FindLoginUserAsync(delegation.LocalAccount, ct) is null
                || !await sessions.IsAuthorizedAsync(delegation, ct)) return InvalidLogin();

            var proof = RandomProof();
            if (!await sessions.AddAsync(CdsSsoSessions.SessionKey(proof), delegation, ct)) return InvalidLogin();
            await sessions.RememberAccountAsync(delegation.Subject, delegation.LocalAccount, ct);
            Response.Cookies.Append(ReadyCookie, proof, Cookie(CdsSsoSessions.RedeemLifetime));
            return Ok(ApiResponse<object>.Ok(new { selected = true }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS account selection unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return LoginUnavailable();
        }
    }

    private string? ReadAccountChoiceKey() =>
        Request.Cookies.TryGetValue(AccountChoiceCookie, out var proof) && proof.Length == 43
            ? CdsSsoSessions.SessionKey(proof) : null;

    public sealed record SelectAccountRequest(string AccountId);
    public sealed record ProjectAccountOption(string Id, string Username, string DisplayName);

    [AllowAnonymous]
    [HttpPost("complete")]
    public async Task<IActionResult> Complete(CancellationToken ct)
    {
        if (!settings.IsForRequest(Request)) return NotFound();
        if (!IsSameOrigin()) return Forbid();

        if (!Request.Cookies.TryGetValue(ReadyCookie, out var proof) || proof.Length != 43)
            return InvalidLogin();

        Response.Cookies.Delete(ReadyCookie, Cookie());
        var sessionKey = CdsSsoSessions.SessionKey(proof);
        try
        {
            var delegation = await sessions.RedeemAsync(sessionKey, ct);
            if (delegation is null || delegation.BindingSession is not null) return InvalidLogin();
            var user = await sessions.FindLoginUserAsync(delegation.LocalAccount, ct);
            if (user is null || !await sessions.IsAuthorizedAsync(delegation, ct)) return InvalidLogin();

            var expires = (int)(delegation.ExpiresAt - DateTime.UtcNow).TotalMinutes;
            if (expires < 1) return InvalidLogin();

            const string clientType = "admin";
            var tokenVersion = await localSessions.GetTokenVersionAsync(user.UserId, clientType, ct);
            expires = Math.Min(expires, AccessLimitMinutes());
            var accessToken = jwt.GenerateAccessToken(user, clientType, sessionKey, tokenVersion, expiresInMinutes: expires);
            await users.UpdateLastLoginAsync(user.UserId);
            await users.UpdateLastActiveAsync(user.UserId);
            logger.LogInformation("MAP user {UserId} logged in via CDS SSO", user.UserId);

            return Ok(ApiResponse<LoginResponse>.Ok(new LoginResponse
            {
                AccessToken = accessToken,
                // Local refresh must never convert a CDS login into a password session.
                RefreshToken = "",
                SessionKey = sessionKey,
                ClientType = clientType,
                ExpiresIn = expires * 60,
                User = new UserInfo
                {
                    UserId = user.UserId,
                    Username = user.Username,
                    DisplayName = user.DisplayName,
                    Role = user.Role,
                    UserType = user.UserType,
                    AvatarFileName = user.AvatarFileName,
                    AvatarUrl = AvatarUrlBuilder.Build(config, user)
                }
            }));
        }
        catch (Exception ex) when (IsUpstreamFailure(ex, ct))
        {
            logger.LogWarning("CDS SSO completion unavailable ({Reason})", ex.GetBaseException().GetType().Name);
            return LoginUnavailable();
        }
    }

    public sealed record BindingRequest(string? Password = null, string? PanelReturnUrl = null);

    private bool HasFreshIdentityProof(string userId) =>
        CdsSsoBindingProof.Verify(Request, protection, settings, userId, User.FindFirst("sessionKey")?.Value);

    private bool IsSameOrigin() => Request.Headers.Origin.ToString() == settings.RedirectUri!.GetLeftPart(UriPartial.Authority);

    private int AccessLimitMinutes() => AuthTokenLifetimes.EffectiveAccessTokenMinutes(
        config.GetValue<int>("Jwt:AccessTokenMinutes", AuthTokenLifetimes.DefaultAccessTokenMinutes),
        config.GetValue<int>("Auth:SessionSlidingDays", AuthTokenLifetimes.DefaultSessionSlidingDays));

    private void SaveFlow(CdsSsoFlow flow, string cookie = FlowCookie) =>
        Response.Cookies.Append(cookie, _flowProtector.Protect(JsonSerializer.Serialize(flow), FlowLifetime), Cookie(FlowLifetime));

    private BadRequestObjectResult InvalidBinding() =>
        BadRequest(ApiResponse<object>.Fail("CDS_BINDING_EXPIRED", "绑定验证已失效，请从账户管理重新开始。"));

    private ObjectResult BindingUnavailable() =>
        StatusCode(503, ApiResponse<object>.Fail("CDS_BINDING_UNAVAILABLE", "暂时无法验证 CDS 账号，请稍后重试。"));

    private CdsSsoFlow? ReadFlow(string cookie)
    {
        if (!Request.Cookies.TryGetValue(cookie, out var encrypted)) return null;
        try { return JsonSerializer.Deserialize<CdsSsoFlow>(_flowProtector.Unprotect(encrypted)); }
        catch (Exception ex) when (ex is CryptographicException or JsonException) { return null; }
    }

    internal static string SafeReturnUrl(string? value) => value is { Length: > 0 and <= 2048 } && value[0] == '/'
        && !value.StartsWith("//", StringComparison.Ordinal) && !value.Contains('\\') && !value.Contains('#')
        && !value.Contains("%5c", StringComparison.OrdinalIgnoreCase)
        && value.Split('?', 2)[0] is not ("/login" or "/login/")
        && !value.Any(char.IsControl) ? value : "/";

    private IActionResult Back(string status, string returnUrl) => LocalRedirect(QueryHelpers.AddQueryString("/login",
        new Dictionary<string, string?> { ["cdsSso"] = status, ["returnUrl"] = returnUrl }));

    private ObjectResult LoginUnavailable() =>
        StatusCode(503, ApiResponse<object>.Fail("CDS_SSO_UNAVAILABLE", "暂时无法验证 CDS 登录，请稍后重试。"));

    private UnauthorizedObjectResult InvalidLogin() =>
        Unauthorized(ApiResponse<object>.Fail("CDS_SSO_INVALID", "CDS 登录已失效或该账号未获授权，请重新登录。"));

    private static CookieOptions Cookie(TimeSpan? maxAge = null) => new()
    {
        Path = "/", Secure = true, HttpOnly = true, SameSite = SameSiteMode.Lax, MaxAge = maxAge, IsEssential = true
    };

    private static string RandomProof() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));

    private static bool IsUpstreamFailure(Exception ex, CancellationToken ct) =>
        ex is HttpRequestException or InvalidOperationException or JsonException or MongoDB.Driver.MongoException
        || (ex is OperationCanceledException && !ct.IsCancellationRequested);
}
