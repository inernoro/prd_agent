using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Fido2NetLib;
using Fido2NetLib.Objects;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers;

[ApiController, Authorize]
[Route(MapLoginSettings.Path)]
[ResponseCache(Location = ResponseCacheLocation.None, NoStore = true)]
[RequestSizeLimit(65536)]
public sealed class MapLoginMethodsController(
    MapLoginSettings settings, MapLoginProof proof, LoginChallenges challenges, IMapLoginStore store,
    GoogleLoginClient google, IUserService users, IAuthSessionService sessions, IJwtService jwt,
    IConfiguration config, ILogger<MapLoginMethodsController> logger, IDeploymentLoginPolicies policies) : ControllerBase
{
    private string Session => User.FindFirst("sessionKey")!.Value;
    private bool Independent => FederatedConsoleSessionPolicy.IsIndependentBrowserSession(User)
        && User.FindFirst("isRoot")?.Value != "1";

    private async Task<User?> VerifiedUserAsync()
    {
        if (!Independent || !settings.IsSameOrigin(Request)) return null;
        var id = this.GetRequiredUserId();
        if (!proof.Verified(Request, id, Session)) return null;
        var user = await users.GetByIdAsync(id);
        return MapLoginSettings.Eligible(user) ? user : null;
    }

    [HttpGet]
    public async Task<IActionResult> Methods(CancellationToken ct)
    {
        if (!settings.Matches(Request) || !FederatedConsoleSessionPolicy.CanUseMap(HttpContext)
            || !MapLoginSettings.Eligible(await users.GetByIdAsync(this.GetRequiredUserId())))
            return Ok(ApiResponse<object>.Ok(new { available = false }));
        var policy = await policies.ReadAsync(ct);
        var googleEnabled = policy.Allows(MapLoginSettings.Google) && await google.IsAvailableAsync(ct);
        var passkeyEnabled = policy.Allows(MapLoginSettings.Passkey) && settings.PasskeyEnabled;
        // A live CDS session can navigate to independent MAP verification, but can't enumerate or edit credentials.
        if (!Independent) return Ok(ApiResponse<object>.Ok(new
        {
            available = googleEnabled || passkeyEnabled,
            googleEnabled, passkeyEnabled, verified = false, items = Array.Empty<object>()
        }));
        var id = this.GetRequiredUserId();
        var bindings = await store.ListAsync(id, ct);
        return Ok(ApiResponse<object>.Ok(new
        {
            available = googleEnabled || passkeyEnabled || bindings.Count > 0,
            googleEnabled, passkeyEnabled, verified = proof.Verified(Request, id, Session),
            items = bindings.Select(b => new { b.BindingId, b.Provider, b.MaskedEmail, b.CreatedAt, b.LastUsedAt })
        }));
    }

    [HttpDelete("{bindingId}")]
    public async Task<IActionResult> Remove(string bindingId, CancellationToken ct)
    {
        if (await VerifiedUserAsync() is not { } user) return Reauth();
        if (!await store.RemoveAsync(user.UserId, bindingId, ct))
            return NotFound(ApiResponse<object>.Fail("LOGIN_BINDING_MISSING", "此登录方式已移除，请刷新列表。"));
        logger.LogInformation("MAP user {UserId} removed a login method", user.UserId);
        return Ok(ApiResponse<object>.Ok(new { removed = true }));
    }

    private ObjectResult Reauth() => StatusCode(403, ApiResponse<object>.Fail("LOGIN_REAUTH",
        "请先用 MAP 密码或企业单点登录重新验证身份，再管理登录方式。"));

    private BadRequestObjectResult InvalidProof() => BadRequest(ApiResponse<object>.Fail("LOGIN_VERIFICATION_INVALID",
        "验证未通过或已过期，请重新开始。"));

    private UnauthorizedObjectResult Unbound() => Unauthorized(ApiResponse<object>.Fail("LOGIN_NOT_BOUND",
        "此登录方式未绑定可用的 MAP 账号。请先用原方式登录，再到「设置 → 账户管理」绑定。"));

    private async Task<IActionResult> BindAsync(MapLoginBinding binding, CancellationToken ct)
    {
        if (!await store.AddAsync(binding, ct))
            return Conflict(ApiResponse<object>.Fail("LOGIN_ALREADY_BOUND", "此登录方式已绑定，请选择其他账号或通行密钥。"));
        logger.LogInformation("MAP user {UserId} added {Provider}", binding.UserId, binding.Provider);
        return Ok(ApiResponse<object>.Ok(new { linked = true }));
    }

    private async Task<IActionResult> SignInAsync(MapLoginBinding binding, long counter, CancellationToken ct)
    {
        const string client = "admin";
        var version = await sessions.GetTokenVersionAsync(binding.UserId, client, ct);
        var user = await users.GetByIdAsync(binding.UserId);
        if (user is null || !MapLoginSettings.Eligible(user) || !await store.UseAsync(binding, counter, ct)) return Unbound();

        var (key, refresh) = await sessions.CreateRefreshSessionAsync(user.UserId, client, ct);
        var access = jwt.GenerateAccessToken(user, client, key, version);
        await users.UpdateLastLoginAsync(user.UserId);
        await users.UpdateLastActiveAsync(user.UserId);
        logger.LogInformation("MAP user {UserId} logged in using {Provider}", user.UserId, binding.Provider);
        return Ok(ApiResponse<LoginResponse>.Ok(new LoginResponse
        {
            AccessToken = access, SessionKey = key, RefreshToken = refresh, ClientType = client,
            ExpiresIn = AuthTokenLifetimes.EffectiveAccessTokenMinutes(
                config.GetValue("Jwt:AccessTokenMinutes", AuthTokenLifetimes.DefaultAccessTokenMinutes),
                config.GetValue("Auth:SessionSlidingDays", AuthTokenLifetimes.DefaultSessionSlidingDays)) * 60,
            User = new UserInfo
            {
                UserId = user.UserId, Username = user.Username, DisplayName = user.DisplayName,
                Role = user.Role, UserType = user.UserType, AvatarFileName = user.AvatarFileName,
                AvatarUrl = AvatarUrlBuilder.Build(config, user)
            }
        }));
    }

    private async Task<bool> AllowsAsync(string method) =>
        (await policies.ReadAsync(HttpContext.RequestAborted)).Allows(method);

    private async Task<bool> PasskeysAvailableAsync() =>
        settings.PasskeyEnabled && settings.IsSameOrigin(Request) && await AllowsAsync(MapLoginSettings.Passkey);

    private Fido2 Passkeys() => new(new Fido2Configuration
    {
        RPID = new Uri(settings.Origin!).IdnHost, RPName = "MAP", Origins = new HashSet<string> { settings.Origin! },
        Timeout = 120000, ChallengeSize = 32
    });
    private string RegistrationPurpose => $"create:{this.GetRequiredUserId()}:{Session}";

    public sealed record PasskeyResponse(string FlowId, JsonElement Credential);

    [HttpPost("passkeys/create/options")]
    public async Task<IActionResult> RegistrationOptions(CancellationToken ct)
    {
        if (!await PasskeysAvailableAsync()) return NotFound();
        if (await VerifiedUserAsync() is not { } user) return Reauth();
        var existing = await store.ListAsync(user.UserId, ct);
        var options = Passkeys().RequestNewCredential(new RequestNewCredentialParams
        {
            User = new Fido2User
            {
                Id = SHA256.HashData(Encoding.UTF8.GetBytes($"{settings.Origin}\n{user.UserId}")),
                Name = user.Username, DisplayName = string.IsNullOrWhiteSpace(user.DisplayName) ? user.Username : user.DisplayName
            },
            ExcludeCredentials = existing.Where(b => b.CredentialId != null)
                .Select(b => new PublicKeyCredentialDescriptor(b.CredentialId!)).ToList(),
            AuthenticatorSelection = new AuthenticatorSelection
            {
                ResidentKey = ResidentKeyRequirement.Required, UserVerification = UserVerificationRequirement.Required
            },
            AttestationPreference = AttestationConveyancePreference.None
        });
        return await OptionsAsync(RegistrationPurpose, options.ToJson());
    }

    [AllowAnonymous, HttpPost("passkeys/login/options")]
    public async Task<IActionResult> AssertionOptions()
    {
        if (!await PasskeysAvailableAsync()) return NotFound();
        var options = Passkeys().GetAssertionOptions(new GetAssertionOptionsParams
        {
            AllowedCredentials = [], UserVerification = UserVerificationRequirement.Required
        });
        return await OptionsAsync("assert", options.ToJson());
    }

    private async Task<IActionResult> OptionsAsync(string purpose, string json)
    {
        var flowId = await challenges.IssueAsync(purpose, json);
        return Ok(ApiResponse<object>.Ok(new { flowId, publicKey = JsonSerializer.Deserialize<JsonElement>(json) }));
    }

    [HttpPost("passkeys/create")]
    public async Task<IActionResult> Register(PasskeyResponse request, CancellationToken ct)
    {
        if (!await PasskeysAvailableAsync()) return NotFound();
        if (await VerifiedUserAsync() is not { } user) return Reauth();
        var original = await challenges.ConsumeAsync<string>(RegistrationPurpose, request.FlowId);
        if (original is null || request.Credential.ValueKind != JsonValueKind.Object) return InvalidProof();
        try
        {
            var options = CredentialCreateOptions.FromJson(original);
            var raw = request.Credential.Deserialize<AuthenticatorAttestationRawResponse>();
            if (raw?.Response is null || raw.RawId is not { Length: > 0 and <= 1023 }
                || raw.Id != WebEncoders.Base64UrlEncode(raw.RawId)) return InvalidProof();
            var credential = await Passkeys().MakeNewCredentialAsync(new MakeNewCredentialParams
            {
                AttestationResponse = raw, OriginalOptions = options,
                IsCredentialIdUniqueToUserCallback = async (args, token) =>
                    await store.FindAsync(MapLoginSettings.Passkey, WebEncoders.Base64UrlEncode(args.CredentialId), token) is null
            }, ct);
            if (!credential.Id.SequenceEqual(raw.RawId)) return InvalidProof();
            return await BindAsync(new MapLoginBinding
            {
                Id = settings.BindingKey(MapLoginSettings.Passkey, raw.Id), Origin = settings.Origin!,
                Provider = MapLoginSettings.Passkey, UserId = user.UserId, UserHandle = options.User.Id,
                CredentialId = credential.Id, PublicKey = credential.PublicKey, SignatureCounter = credential.SignCount
            }, ct);
        }
        catch (Exception e) when (IsInvalidWebAuthn(e)) { return InvalidProof(); }
    }

    [AllowAnonymous, HttpPost("passkeys/login")]
    public async Task<IActionResult> AssertPasskey(PasskeyResponse request, CancellationToken ct)
    {
        if (!await PasskeysAvailableAsync()) return NotFound();
        var original = await challenges.ConsumeAsync<string>("assert", request.FlowId);
        if (original is null || request.Credential.ValueKind != JsonValueKind.Object) return InvalidProof();
        try
        {
            var raw = request.Credential.Deserialize<AuthenticatorAssertionRawResponse>();
            if (raw?.Response?.UserHandle is not { Length: > 0 } handle || raw.RawId is not { Length: > 0 and <= 1023 }
                || raw.Id != WebEncoders.Base64UrlEncode(raw.RawId)) return InvalidProof();
            var binding = await store.FindAsync(MapLoginSettings.Passkey, raw.Id, ct);
            if (binding?.PublicKey is null || binding.UserHandle is null || binding.CredentialId is null
                || !binding.UserHandle.SequenceEqual(handle) || !binding.CredentialId.SequenceEqual(raw.RawId)) return Unbound();
            var result = await Passkeys().MakeAssertionAsync(new MakeAssertionParams
            {
                AssertionResponse = raw, OriginalOptions = Fido2NetLib.AssertionOptions.FromJson(original),
                StoredPublicKey = binding.PublicKey, StoredSignatureCounter = checked((uint)binding.SignatureCounter),
                IsUserHandleOwnerOfCredentialIdCallback = (args, _) => Task.FromResult(
                    binding.UserHandle.SequenceEqual(args.UserHandle) && binding.CredentialId.SequenceEqual(args.CredentialId))
            }, ct);
            return await SignInAsync(binding, result.SignCount, ct);
        }
        catch (Exception e) when (IsInvalidWebAuthn(e)) { return InvalidProof(); }
    }

    private static bool IsInvalidWebAuthn(Exception e) =>
        e is Fido2VerificationException or JsonException or FormatException or ArgumentException or CryptographicException;

    private const string GoogleNavigate = "__Host-map-google-navigate";
    private const string GoogleFlow = "__Host-map-google-flow";
    private const string GoogleReady = "__Host-map-google-ready";
    private const string SettingsPage = "/settings?tab=account";
    private static CookieOptions FlowCookie() => new()
    {
        Secure = true, HttpOnly = true, Path = "/", SameSite = SameSiteMode.Lax, MaxAge = LoginChallenges.Lifetime
    };

    public sealed record GoogleStartRequest(string? ReturnUrl);
    private sealed record GoogleGrant(GoogleLoginIdentity Identity, string? BindingId);

    [AllowAnonymous, HttpPost("google/start")]
    public Task<IActionResult> StartGoogle(GoogleStartRequest request) =>
        BeginGoogleAsync(CdsSsoController.SafeReturnUrl(request.ReturnUrl), null);

    [HttpPost("google/bind/start")]
    public async Task<IActionResult> StartGoogleBinding()
    {
        if (await VerifiedUserAsync() is not { } user) return Reauth();
        return await BeginGoogleAsync(SettingsPage, user.UserId);
    }

    private async Task<IActionResult> BeginGoogleAsync(string back, string? account)
    {
        if (!settings.IsSameOrigin(Request) || !await AllowsAsync(MapLoginSettings.Google)
            || !await google.IsAvailableAsync(HttpContext.RequestAborted)) return NotFound();
        var state = LoginChallenges.RandomId();
        var flow = new GoogleLoginFlow(LoginChallenges.RandomId(), LoginChallenges.RandomId(), back,
            account, account is null ? null : Session);
        var id = await challenges.IssueAsync("google:" + state, flow);
        Response.Cookies.Delete(GoogleReady, FlowCookie());
        Response.Cookies.Append(GoogleFlow, id, FlowCookie());
        var navigation = await challenges.IssueAsync("google-navigate", google.AuthorizationUrl(state, flow));
        Response.Cookies.Append(GoogleNavigate, navigation, FlowCookie());
        return Ok(ApiResponse<object>.Ok(new { url = MapLoginSettings.Path + "/google/authorize" }));
    }

    // A same-origin navigation keeps the issuer and all outbound parameters under server control.
    [AllowAnonymous, HttpGet("google/authorize")]
    public async Task<IActionResult> GoogleAuthorize()
    {
        if (!settings.GoogleEnabled || !settings.Matches(Request)
            || !await AllowsAsync(MapLoginSettings.Google)) return NotFound();
        Response.Headers["Referrer-Policy"] = "no-referrer";
        Response.Headers.CacheControl = "no-store";
        Response.Cookies.Delete(GoogleNavigate, FlowCookie());
        var url = await challenges.ConsumeAsync<string>("google-navigate", Request.Cookies[GoogleNavigate]);
        return url is null ? LocalRedirect("/login?googleLogin=expired") : Redirect(url);
    }

    [AllowAnonymous, HttpGet("google/callback")]
    public async Task<IActionResult> GoogleCallback(string? state, string? code, string? error, CancellationToken ct)
    {
        if (!settings.GoogleEnabled || !settings.Matches(Request)
            || !await AllowsAsync(MapLoginSettings.Google)) return NotFound();
        Response.Headers["Referrer-Policy"] = "no-referrer";
        var flow = state is { Length: 43 }
            ? await challenges.ConsumeAsync<GoogleLoginFlow>("google:" + state, Request.Cookies[GoogleFlow]) : null;
        if (flow is null) return LocalRedirect("/login?googleLogin=expired");
        Response.Cookies.Delete(GoogleFlow, FlowCookie());
        IActionResult Back(string result) => LocalRedirect(flow.Account is null
            ? QueryHelpers.AddQueryString("/login", new Dictionary<string, string?>
                { ["googleLogin"] = result, ["returnUrl"] = flow.ReturnUrl })
            : QueryHelpers.AddQueryString(SettingsPage, "googleBind", result));
        if (error == "access_denied") return Back("cancelled");
        if (error == "unavailable") return Back("unavailable");
        if (error is not null || code is not { Length: 43 }) return Back("denied");
        try
        {
            var identity = await google.RedeemAsync(code, flow, ct);
            if (identity is null) return Back("denied");
            var binding = await store.FindAsync(MapLoginSettings.Google, identity.Subject, ct);
            if (flow.Account is null && binding is null) return Back("unbound");
            if (flow.Account is not null && binding is not null) return Back("conflict");
            var grant = new GoogleGrant(identity, binding?.BindingId);
            var id = await challenges.IssueAsync(GooglePurpose(flow.Account, flow.Session), grant);
            Response.Cookies.Append(GoogleReady, id, FlowCookie());
            return Back("complete");
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or InvalidOperationException
            || e is OperationCanceledException && !ct.IsCancellationRequested)
        {
            logger.LogWarning("Google login unavailable ({Reason})", e.GetBaseException().GetType().Name);
            return Back("unavailable");
        }
    }

    private static string GooglePurpose(string? account, string? session) =>
        account is null ? "google-login" : $"google-bind:{account}:{session}";

    private Task<GoogleGrant?> TakeGoogleGrantAsync(string? account)
    {
        Response.Cookies.Delete(GoogleReady, FlowCookie());
        return challenges.ConsumeAsync<GoogleGrant>(GooglePurpose(account, account is null ? null : Session), Request.Cookies[GoogleReady]);
    }

    [HttpPost("google/bind")]
    public async Task<IActionResult> BindGoogle(CancellationToken ct)
    {
        if (!settings.GoogleEnabled || !await AllowsAsync(MapLoginSettings.Google)) return NotFound();
        if (await VerifiedUserAsync() is not { } user) return Reauth();
        var grant = await TakeGoogleGrantAsync(user.UserId);
        if (grant is null || grant.BindingId is not null) return InvalidProof();
        return await BindAsync(new MapLoginBinding
        {
            Id = settings.BindingKey(MapLoginSettings.Google, grant.Identity.Subject), Provider = MapLoginSettings.Google,
            Origin = settings.GoogleScope!, UserId = user.UserId, MaskedEmail = grant.Identity.MaskedEmail
        }, ct);
    }

    [AllowAnonymous, HttpPost("google/login")]
    public async Task<IActionResult> LoginGoogle(CancellationToken ct)
    {
        if (!settings.GoogleEnabled || !settings.IsSameOrigin(Request) || !await AllowsAsync(MapLoginSettings.Google)) return NotFound();
        var grant = await TakeGoogleGrantAsync(null);
        if (grant?.BindingId is null) return InvalidProof();
        var binding = await store.FindAsync(MapLoginSettings.Google, grant.Identity.Subject, ct);
        if (binding?.BindingId != grant.BindingId) return Unbound();
        return await SignInAsync(binding, 0, ct);
    }
}
