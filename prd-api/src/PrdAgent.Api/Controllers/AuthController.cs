using System.Security.Cryptography;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Authorization;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Models.Requests;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services;
using PrdAgent.Api.Services.AccountAudit;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Database;
using MongoDB.Driver;

namespace PrdAgent.Api.Controllers;

/// <summary>
/// 用户认证控制器
/// </summary>
[ApiController]
[Route("api/v1/auth")]
public class AuthController : ControllerBase
{
    private readonly IUserService _userService;
    private readonly IJwtService _jwtService;
    private readonly ILoginAttemptService _loginAttemptService;
    private readonly IAuthSessionService _authSessionService;
    private readonly IDeploymentLoginPolicies _policies;
    private readonly MongoDbContext _db;
    private readonly IConfiguration _cfg;
    private readonly ILogger<AuthController> _logger;

    public AuthController(
        IUserService userService, 
        IJwtService jwtService,
        ILoginAttemptService loginAttemptService,
        IAuthSessionService authSessionService,
        MongoDbContext db,
        IConfiguration cfg,
        ILogger<AuthController> logger,
        IDeploymentLoginPolicies policies)
    {
        _userService = userService;
        _jwtService = jwtService;
        _loginAttemptService = loginAttemptService;
        _authSessionService = authSessionService;
        _db = db;
        _policies = policies;
        _cfg = cfg;
        _logger = logger;
    }

    /// <summary>access token 有效期（秒），由 Jwt:AccessTokenMinutes 决定，默认 7 天。</summary>
    /// <remarks>归一化必须与 Program.cs 传给 JwtService 的口径一致，否则会出现
    /// 「回报的 expiresIn 与 token 实际过期时间不符」——两边都走 AuthTokenLifetimes。</remarks>
    private int AccessTokenExpiresInSeconds()
        => AuthTokenLifetimes.EffectiveAccessTokenMinutes(
            _cfg.GetValue<int>("Jwt:AccessTokenMinutes", AuthTokenLifetimes.DefaultAccessTokenMinutes),
            _cfg.GetValue<int>("Auth:SessionSlidingDays", AuthTokenLifetimes.DefaultSessionSlidingDays)) * 60;

    private string GetRootUsername() =>
        (_cfg["ROOT_ACCESS_USERNAME"] ?? string.Empty).Trim();

    private string GetRootPassword() =>
        (_cfg["ROOT_ACCESS_PASSWORD"] ?? string.Empty).Trim();

    private bool IsRootEnabled()
    {
        var u = GetRootUsername();
        var p = GetRootPassword();
        return !string.IsNullOrWhiteSpace(u) && !string.IsNullOrWhiteSpace(p);
    }

    private bool IsRootCredential(string username, string password)
    {
        if (!IsRootEnabled()) return false;
        var u = GetRootUsername();
        var p = GetRootPassword();
        return string.Equals(u, (username ?? string.Empty).Trim(), StringComparison.Ordinal)
               && string.Equals(p, (password ?? string.Empty).Trim(), StringComparison.Ordinal);
    }

    private static bool IsTruthy(string? value)
    {
        return string.Equals(value, "1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "true", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "yes", StringComparison.OrdinalIgnoreCase)
            || string.Equals(value, "on", StringComparison.OrdinalIgnoreCase);
    }

    private bool IsPasswordLoginBreakGlassEnabled()
    {
        return IsTruthy(_cfg["MAP_PASSWORD_LOGIN_BREAK_GLASS"])
            || IsTruthy(_cfg["PASSWORD_LOGIN_BREAK_GLASS"])
            || IsTruthy(_cfg["MIDUO_SSO_PASSWORD_LOGIN_BREAK_GLASS"]);
    }

    /// <summary>
    /// 用户注册
    /// </summary>
    [HttpPost("register")]
    [ProducesResponseType(typeof(ApiResponse<RegisterResponse>), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> Register([FromBody] RegisterRequest request)
    {
        try
        {
            // 验证请求参数
            var (isValid, errorMessage) = request.Validate();
            if (!isValid)
            {
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, errorMessage!));
            }

            // 验证密码强度
            var passwordError = PasswordValidator.Validate(request.Password);
            if (passwordError != null)
            {
                return BadRequest(ApiResponse<object>.Fail(
                    ErrorCodes.WEAK_PASSWORD, 
                    passwordError));
            }

            // 验证邀请码
            var isInviteCodeValid = await _userService.ValidateInviteCodeAsync(request.InviteCode);
            if (!isInviteCodeValid)
            {
                return BadRequest(ApiResponse<object>.Fail(
                    ErrorCodes.INVALID_INVITE_CODE, 
                    "邀请码无效或已使用"));
            }

            var user = await _userService.RegisterAsync(
                request.Username,
                request.Password,
                request.InviteCode,
                request.Role,
                request.DisplayName);

            var response = new RegisterResponse
            {
                UserId = user.UserId,
                Username = user.Username,
                Role = user.Role,
                CreatedAt = user.CreatedAt
            };

            _logger.LogInformation("User registered: {Username}", user.Username);

            return CreatedAtAction(nameof(Register), ApiResponse<RegisterResponse>.Ok(response));
        }
        catch (ArgumentException ex)
        {
            var errorCode = ex.Message.Contains("用户名") 
                ? ErrorCodes.USERNAME_EXISTS 
                : ErrorCodes.INVALID_INVITE_CODE;
            return BadRequest(ApiResponse<object>.Fail(errorCode, ex.Message));
        }
    }

    /// <summary>
    /// 用户登录
    /// </summary>
    [HttpPost("login")]
    [ProducesResponseType(typeof(ApiResponse<LoginResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status401Unauthorized)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status429TooManyRequests)]
    public async Task<IActionResult> Login([FromBody] LoginRequest request)
    {
        // 验证请求参数
        var (isValid, errorMessage) = request.Validate();
        if (!isValid)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, errorMessage!));
        }

        async Task<IActionResult?> CheckLockoutAsync()
        {
            if (!await _loginAttemptService.IsLockedAsync(request.Username)) return null;
            var remainingSeconds = await _loginAttemptService.GetLockoutRemainingSecondsAsync(request.Username);
            return StatusCode(StatusCodes.Status429TooManyRequests,
                ApiResponse<object>.Fail(
                    ErrorCodes.ACCOUNT_LOCKED,
                    $"账号已被锁定，请在 {remainingSeconds} 秒后重试"));
        }

        if (!request.EmergencyPassword && await CheckLockoutAsync() is { } locked) return locked;

        var ct = (request.ClientType ?? string.Empty).Trim().ToLowerInvariant();

        // root 破窗账户：不落库，固定“账号+密码”来自环境变量，重启生效
        if (!request.EmergencyPassword && ct == "admin" && IsRootCredential(request.Username, request.Password))
        {
            var rootUser = new User
            {
                UserId = "root",
                Username = "root",
                DisplayName = "ROOT",
                Role = UserRole.ADMIN,
                Status = UserStatus.Active
            };

            var tokenVersionRoot = await _authSessionService.GetTokenVersionAsync(rootUser.UserId, ct);
            var (sessionKeyRoot, refreshTokenRoot) = await _authSessionService.CreateRefreshSessionAsync(rootUser.UserId, ct);
            var accessTokenRoot = _jwtService.GenerateAccessToken(rootUser, ct, sessionKeyRoot, tokenVersionRoot);

            var responseRoot = new LoginResponse
            {
                AccessToken = accessTokenRoot,
                RefreshToken = refreshTokenRoot,
                SessionKey = sessionKeyRoot,
                ClientType = ct,
                ExpiresIn = AccessTokenExpiresInSeconds(),
                User = new UserInfo
                {
                    UserId = rootUser.UserId,
                    Username = rootUser.Username,
                    DisplayName = rootUser.DisplayName,
                    Role = rootUser.Role,
                    UserType = rootUser.UserType,
                    BotKind = rootUser.BotKind,
                    AvatarFileName = null,
                    AvatarUrl = null
                }
            };

            _logger.LogWarning("ROOT login used (clientType=admin)");
            return Ok(ApiResponse<LoginResponse>.Ok(responseRoot));
        }

        var cancellation = HttpContext.RequestAborted;
        var policy = ct == "admin" && !IsPasswordLoginBreakGlassEnabled() ? await _policies.ReadAsync(cancellation) : null;
        var settings = policy is null ? null
            : await _db.AppSettings.Find(x => x.Id == "global").FirstOrDefaultAsync(cancellation);
        var restricted = policy?.PasswordDisabled(settings) == true;
        var emergency = request.EmergencyPassword && ct == "admin" && restricted
            ? EmergencyPasswordLogin.Read(HttpContext, policy!.Version(settings)) : null;
        if (request.EmergencyPassword && emergency == null)
            return StatusCode(403, ApiResponse<object>.Fail(EmergencyPasswordLogin.Expired, "应急入口已失效，请重新使用米多星球登录。"));
        if (restricted && emergency == null)
        {
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("PASSWORD_LOGIN_DISABLED", "当前环境已禁用密码登录，请使用 SSO 登录"));
        }

        // 输错用户名允许在有效期内更正，不能查询其他账号的锁定状态或累计其失败次数。
        if (emergency != null && !emergency.MatchesUsername(request.Username))
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.INVALID_CREDENTIALS, "用户名或密码错误"));
        if (emergency != null && await CheckLockoutAsync() is { } emergencyLocked) return emergencyLocked;

        // 回执签发后账号可能改名，校验密码及累计失败次数前再次确认归属。
        if (emergency != null && (await _userService.GetByUsernameAsync(request.Username))?.UserId != emergency.UserId)
            return StatusCode(403, ApiResponse<object>.Fail(EmergencyPasswordLogin.Expired, "应急入口已失效，请重新使用米多星球登录。"));

        var user = await _userService.ValidateCredentialsAsync(request.Username, request.Password);
        
        if (user == null || (emergency is { } proof && user.UserId != proof.UserId))
        {
            // 记录失败尝试
            if (user == null) await _loginAttemptService.RecordFailedAttemptAsync(request.Username);
            
            _logger.LogWarning("Failed login attempt for user: {Username}", request.Username);
            
            return Unauthorized(ApiResponse<object>.Fail(
                ErrorCodes.INVALID_CREDENTIALS, 
                "用户名或密码错误"));
        }

        if (user.Status == UserStatus.Disabled)
        {
            return StatusCode(StatusCodes.Status403Forbidden, 
                ApiResponse<object>.Fail(ErrorCodes.ACCOUNT_DISABLED, "账号已被禁用"));
        }

        var requestId = HttpContext.Items["RequestId"]?.ToString() ?? HttpContext.TraceIdentifier;
        if (emergency is { } permit)
        {
            EmergencyPasswordLogin.Clear(HttpContext);
            if (user.MiduoSsoSubjectHash != permit.SubjectHash || !EmergencyPasswordLogin.Approved(user, permit.ExternalIdHash)
                || user.EmergencyPasswordGeneration != permit.Generation
                || !await EmergencyPasswordLogin.CanUseAsync(HttpContext, user, cancellation))
                return StatusCode(403, ApiResponse<object>.Fail(EmergencyPasswordLogin.Expired, "应急入口已失效，请重新使用米多星球登录。"));
            if (EmergencyPasswordLogin.Remaining(user) == 0)
                return StatusCode(403, ApiResponse<object>.Fail(EmergencyPasswordLogin.Exhausted, "3 次应急登录已用完，请联系管理员解锁。"));
            if (await _db.Users.Find(x => x.MiduoSsoUserIdHash == permit.ExternalIdHash
                    || (x.UserId != permit.UserId && x.EmergencyPasswordIdentity == permit.ExternalIdHash && x.EmergencyPasswordUntil > DateTime.UtcNow)).AnyAsync(cancellation)
                || !await EmergencyPasswordLogin.ClaimAsync(_db.ApiRequestLogs, permit.AuditId, requestId, cancellation))
                return StatusCode(403, ApiResponse<object>.Fail(EmergencyPasswordLogin.Expired, "应急入口已失效，请重新使用米多星球登录。"));
        }

        var tokenVersion = await _authSessionService.GetTokenVersionAsync(user.UserId, ct);
        int? remaining = null;
        if (emergency != null)
        {
            remaining = await EmergencyPasswordLogin.ConsumeAsync(_db.Users, user, requestId, cancellation);
            if (remaining == null)
                return StatusCode(403, ApiResponse<object>.Fail("EMERGENCY_PASSWORD_UNAVAILABLE", "应急登录次数已用完或账号状态已变化，请联系管理员。"));
        }

        string sessionKey, refreshToken, accessToken;
        try
        {
            (sessionKey, refreshToken) = await _authSessionService.CreateRefreshSessionAsync(user.UserId, ct);
            accessToken = _jwtService.GenerateAccessToken(user, ct, sessionKey, tokenVersion);
            await _loginAttemptService.ResetAttemptsAsync(request.Username);
            await _userService.UpdateLastLoginAsync(user.UserId);
            await _userService.UpdateLastActiveAsync(user.UserId);
        }
        catch when (remaining.HasValue)
        {
            await EmergencyPasswordLogin.ReleaseAsync(_db.Users, user, requestId);
            throw;
        }
        if (remaining.HasValue && PrdAgent.Infrastructure.Security.DeploymentAuthority.IsAuthoritativeDeployment(_cfg))
            await EmergencyPasswordLogin.NotifyAsync(HttpContext.RequestServices.GetRequiredService<AdminNotificationEventService>(),
                _logger, user.UserId, requestId, remaining.Value);
        if (emergency == null && ct == "admin")
            HttpContext?.RequestServices?.GetService<MapLoginProof>()?.Record(Request, user, sessionKey);
        if (emergency == null && ct == "admin" && user.UserType == UserType.Human && !user.MustResetPassword
            && HttpContext?.RequestServices?.GetService<CdsSsoSettings>() is { IsProjectClient: false } cds
            && HttpContext.RequestServices.GetService<IDataProtectionProvider>() is { } bindingProtection)
        {
            try { CdsSsoBindingProof.RecordForRequest(Request, bindingProtection, cds, user.UserId, sessionKey); }
            catch (Exception ex) when (ex is CryptographicException or InvalidOperationException)
            {
                _logger.LogWarning("CDS account binding proof unavailable ({Reason})", ex.GetType().Name);
            }
        }

        var avatarUrl = AvatarUrlBuilder.Build(_cfg, user);

        var response = new LoginResponse
        {
            AccessToken = accessToken,
            RefreshToken = refreshToken,
            SessionKey = sessionKey,
            ClientType = ct,
            ExpiresIn = AccessTokenExpiresInSeconds(),
            User = new UserInfo
            {
                UserId = user.UserId,
                Username = user.Username,
                DisplayName = user.DisplayName,
                Role = user.Role,
                UserType = user.UserType,
                BotKind = user.BotKind,
                AvatarFileName = user.AvatarFileName,
                AvatarUrl = avatarUrl
            },
            EmergencyPasswordRemaining = remaining,
            MustResetPassword = user.MustResetPassword
        };

        _logger.LogInformation("User logged in: {Username}", user.Username);

        return Ok(ApiResponse<LoginResponse>.Ok(response));
    }

    /// <summary>
    /// 验证密码强度
    /// </summary>
    [HttpPost("validate-password")]
    [ProducesResponseType(typeof(ApiResponse<PasswordValidationResponse>), StatusCodes.Status200OK)]
    public IActionResult ValidatePassword([FromBody] ValidatePasswordRequest request)
    {
        var error = PasswordValidator.Validate(request.Password);
        var score = PasswordValidator.GetStrengthScore(request.Password);

        var response = new PasswordValidationResponse
        {
            IsValid = error == null,
            Message = error,
            StrengthScore = score,
            StrengthLevel = score switch
            {
                >= 80 => "strong",
                >= 60 => "medium",
                >= 40 => "weak",
                _ => "very_weak"
            }
        };

        return Ok(ApiResponse<PasswordValidationResponse>.Ok(response));
    }

    [Authorize]
    [HttpPost("end-view")]
    public async Task<IActionResult> EndView([FromServices] AuditSessions sessions)
    {
        if (HttpContext.Features.Get<ViewGrant>() == null) return Forbid();
        await sessions.EndAsync(User);
        return Ok(ApiResponse<object>.Ok(new { ended = true }));
    }

    [Authorize]
    [HttpPost("end-session")]
    public async Task<IActionResult> EndSession([FromServices] ICacheManager cache)
    {
        var identity = HttpContext.Features.Get<AccountAuditEvent>()?.Identity;
        var key = User.FindFirst("sessionKey")?.Value;
        if (identity?.Source != "map" || key == null ||
            !key.StartsWith(AuthRefreshSession.DirectAdminPrefix, StringComparison.Ordinal)) return Forbid();
        await cache.RemoveAsync(CacheKeys.ForAuthRefresh(identity.ActorId, "admin", key));
        return Ok(ApiResponse<object>.Ok(new { ended = true }));
    }

    /// <summary>
    /// 刷新令牌
    /// </summary>
    [HttpPost("refresh")]
    [ProducesResponseType(typeof(ApiResponse<LoginResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status401Unauthorized)]
    public async Task<IActionResult> RefreshToken([FromBody] RefreshTokenRequest request)
    {
        // 验证请求参数
        var (isValid, errorMessage) = request.Validate();
        if (!isValid)
        {
            return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, errorMessage!));
        }

        var ct = (request.ClientType ?? string.Empty).Trim().ToLowerInvariant();
        if (request.SessionKey.Trim().StartsWith("view-", StringComparison.Ordinal))
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "查看身份不能续期，请重新登录"));
        if (CdsSsoSessions.IsDelegated(request.SessionKey))
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "请通过 CDS 重新登录"));

        var ok = await _authSessionService.ValidateRefreshTokenAsync(
            request.UserId,
            ct,
            request.SessionKey,
            request.RefreshToken);

        if (!ok)
        {
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "刷新令牌无效或已过期"));
        }

        // refresh 成功：签发新的 access token（tokenVersion 不变；踢下线通过 bump tokenVersion 实现）
        if (ct == "admin" && string.Equals((request.UserId ?? string.Empty).Trim(), "root", StringComparison.Ordinal) && IsRootEnabled())
        {
            var rootUser = new User
            {
                UserId = "root",
                Username = "root",
                DisplayName = "ROOT",
                Role = UserRole.ADMIN,
                Status = UserStatus.Active
            };
            var tokenVersionRoot = await _authSessionService.GetTokenVersionAsync(rootUser.UserId, ct);
            var accessTokenRoot = _jwtService.GenerateAccessToken(rootUser, ct, request.SessionKey, tokenVersionRoot);

            var responseRoot = new LoginResponse
            {
                AccessToken = accessTokenRoot,
                RefreshToken = request.RefreshToken,
                SessionKey = request.SessionKey,
                ClientType = ct,
                ExpiresIn = AccessTokenExpiresInSeconds(),
                User = new UserInfo
                {
                    UserId = rootUser.UserId,
                    Username = rootUser.Username,
                    DisplayName = rootUser.DisplayName,
                    Role = rootUser.Role,
                    UserType = rootUser.UserType,
                    BotKind = rootUser.BotKind,
                    AvatarFileName = null,
                    AvatarUrl = null
                }
            };

            return Ok(ApiResponse<LoginResponse>.Ok(responseRoot));
        }

        var user = await _userService.GetByIdAsync(request.UserId!);
        if (user == null || user.Status == UserStatus.Disabled)
        {
            return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "账号无效"));
        }

        if (user.SessionValidFrom is { } cutoff)
        {
            var session = await HttpContext.RequestServices.GetRequiredService<ICacheManager>()
                .GetAsync<AuthRefreshSession>(CacheKeys.ForAuthRefresh(user.UserId, ct, request.SessionKey));
            if (session == null || session.CreatedAt <= cutoff)
                return Unauthorized(ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "账号状态已更改，请重新登录"));
        }
        var tokenVersion = await _authSessionService.GetTokenVersionAsync(user.UserId, ct);
        var accessToken = _jwtService.GenerateAccessToken(user, ct, request.SessionKey, tokenVersion);

        var avatarUrl2 = AvatarUrlBuilder.Build(_cfg, user);

        var response = new LoginResponse
        {
            AccessToken = accessToken,
            RefreshToken = request.RefreshToken, // 本实现不旋转 refresh token（滑动续期已在 ValidateRefreshTokenAsync 中完成）
            SessionKey = request.SessionKey,
            ClientType = ct,
            ExpiresIn = AccessTokenExpiresInSeconds(),
            User = new UserInfo
            {
                UserId = user.UserId,
                Username = user.Username,
                DisplayName = user.DisplayName,
                Role = user.Role,
                UserType = user.UserType,
                BotKind = user.BotKind,
                AvatarFileName = user.AvatarFileName,
                AvatarUrl = avatarUrl2
            }
        };

        return Ok(ApiResponse<LoginResponse>.Ok(response));
    }

    /// <summary>
    /// 重置密码（用户首次登录后强制重置密码）
    /// </summary>
    [HttpPost("reset-password")]
    [Authorize]
    [ProducesResponseType(typeof(ApiResponse<ResetPasswordResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> ResetPassword([FromBody] ResetPasswordRequest request)
    {
        // 验证请求参数
        if (string.IsNullOrWhiteSpace(request?.UserId))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_FORMAT", "userId 不能为空"));
        }

        if (string.IsNullOrWhiteSpace(request?.NewPassword))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_FORMAT", "新密码不能为空"));
        }

        if (request.NewPassword != request.ConfirmPassword)
        {
            return BadRequest(ApiResponse<object>.Fail("PASSWORD_MISMATCH", "两次输入的密码不一致"));
        }

        // 验证新密码强度
        var passwordError = PasswordValidator.Validate(request.NewPassword);
        if (passwordError != null)
        {
            return BadRequest(ApiResponse<object>.Fail("WEAK_PASSWORD", passwordError));
        }

        var currentUserId = this.GetRequiredUserId();
        if (!string.Equals(currentUserId, request.UserId.Trim(), StringComparison.Ordinal))
        {
            return Forbid();
        }

        // 获取用户
        var user = await _userService.GetByIdAsync(request.UserId);
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        // 更新密码和 MustResetPassword 标志
        var passwordHash = BCrypt.Net.BCrypt.HashPassword(request.NewPassword);
        await _userService.UpdatePasswordAsync(user.UserId, passwordHash);
        await _userService.UpdateMustResetPasswordAsync(user.UserId, false);

        _logger.LogInformation("User {UserId} reset password (first login)", user.UserId);

        return Ok(ApiResponse<ResetPasswordResponse>.Ok(new ResetPasswordResponse
        {
            UserId = user.UserId,
            ResetAt = DateTime.UtcNow
        }));
    }

    /// <summary>
    /// 自助改密（任何时候，凭旧密码）
    /// </summary>
    /// <remarks>
    /// 与上面的 reset-password 是两件事：那条是「首次登录被强制改」，不问旧密码，
    /// 靠 MustResetPassword 这个一次性状态兜着；这条是用户随时能走的自助入口，
    /// 所以必须验旧密码，否则一个被借走的浏览器就能永久夺号。
    ///
    /// 改完把两端的 tokenVersion 都抬一格并清掉 refresh 会话，让别处已经登录的
    /// 会话立刻失效——密码改了旧会话还活着，等于没改。当前这一端会拿到一副新令牌，
    /// 不至于自己把自己踢下线。
    /// </remarks>
    [HttpPost("change-password")]
    [Authorize]
    [ProducesResponseType(typeof(ApiResponse<LoginResponse>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> ChangePassword([FromBody] ChangePasswordRequest request)
    {
        if (string.IsNullOrWhiteSpace(request?.CurrentPassword))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_FORMAT", "请先填写当前密码"));
        }

        if (string.IsNullOrWhiteSpace(request?.NewPassword))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_FORMAT", "新密码不能为空"));
        }

        if (request.NewPassword != request.ConfirmPassword)
        {
            return BadRequest(ApiResponse<object>.Fail("PASSWORD_MISMATCH", "两次输入的新密码不一致"));
        }

        if (string.Equals(request.CurrentPassword, request.NewPassword, StringComparison.Ordinal))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_FORMAT", "新密码不能与当前密码相同"));
        }

        var passwordError = PasswordValidator.Validate(request.NewPassword);
        if (passwordError != null)
        {
            return BadRequest(ApiResponse<object>.Fail("WEAK_PASSWORD", passwordError));
        }

        var userId = this.GetRequiredUserId();

        // root 是环境变量里的破窗账户，不落库，改不了——说清楚而不是报「用户不存在」。
        if (string.Equals(userId, "root", StringComparison.Ordinal))
        {
            return BadRequest(ApiResponse<object>.Fail(
                "ROOT_PASSWORD_IMMUTABLE",
                "ROOT 是环境变量里的应急账户，密码只能改部署配置。请用正式管理员账号登录后再改密。"));
        }

        var user = await _userService.GetByIdAsync(userId);
        if (user == null)
        {
            return NotFound(ApiResponse<object>.Fail("USER_NOT_FOUND", "用户不存在"));
        }

        // 被停用的账号不许在这里续命。停用之后既有 access token 还在有效期内，
        // 如果放它改密码，它会拿到一套全新的令牌——然后在每次过期前再改一次，
        // 永远登着。停用这个动作就形同虚设。
        if (user.Status != UserStatus.Active)
        {
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("USER_DISABLED", "账号已被停用，无法修改密码。请联系管理员。"));
        }

        if (string.IsNullOrWhiteSpace(user.PasswordHash)
            || !BCrypt.Net.BCrypt.Verify(request.CurrentPassword, user.PasswordHash))
        {
            return BadRequest(ApiResponse<object>.Fail("INVALID_CREDENTIALS", "当前密码不正确"));
        }

        // 条件更新，只许一个赢。校验旧密码和写新密码之间有一段窗口，两个会话可以
        // 同时通过校验；都无条件写下去的话，两边接着各自清会话、各自签发新会话——
        // 密码没写赢的那一方仍然登着，而「改密码会把其它设备踢下线」当场落空。
        var replaced = await _userService.TryReplacePasswordAsync(
            user.UserId, user.PasswordHash, BCrypt.Net.BCrypt.HashPassword(request.NewPassword));
        if (!replaced)
        {
            return Conflict(ApiResponse<object>.Fail("PASSWORD_CHANGED_ELSEWHERE",
                "这个账号的密码刚刚在别处改过了，本次修改没有生效。请用新密码重新登录后再试。"));
        }
        // 这里**不再**单独清一次 MustResetPassword——那一句已经并进上面那个条件更新。
        // 拆成两句的话有这么一段窗口：换密成功之后、清标记之前，管理员的重置端点原子地
        // 写下临时密码 + MustResetPassword=true，紧接着这一句无条件把标记抹回 false，
        // 于是管理员刚发的临时密码不再强制首登改密，而这一侧还照常签发了新会话。

        // 发新令牌之前再确认一次账号还是启用的。
        //
        // 换密那句已经是「只有仍然启用才写得进去」的原子更新，但它管不到这之后：
        // 管理员在换密成功与签发之间把人停掉的话，下面这段会照着**换密时那一刻**的
        // 快照继续走——先把会话版本推上去（盖过管理员刚做的踢下线），再签一套当前版本的
        // 新令牌，于是被停用的账号又拿到了完整凭据。
        //
        // 这里重读一次并不能把窗口缩到零（真要零得把签发也并进同一个原子操作），
        // 但它把「管理员的停用被我方随后签发的令牌抵消」这一段堵上了：重读发现已停用就
        // 只吊销、不签发。已知边界写在这里，不假装它是完全互斥。
        var stillActive = await _userService.GetByIdAsync(user.UserId);
        if (stillActive is null || stillActive.Status != UserStatus.Active)
        {
            foreach (var clientType in new[] { "admin", "desktop" })
            {
                await _authSessionService.RemoveAllRefreshSessionsAsync(user.UserId, clientType);
                await _authSessionService.BumpTokenVersionAsync(user.UserId, clientType);
            }
            _logger.LogWarning("User {UserId} 改密期间被停用，已吊销会话且不签发新令牌", user.UserId);
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("USER_DISABLED", "账号已被停用，无法修改密码。请联系管理员。"));
        }

        // 两端一起收口。JwtService 只认这两个 clientType，别处传什么它都会归一到 desktop，
        // 所以这里穷举它们就等于穷举了全部会话。
        foreach (var clientType in new[] { "admin", "desktop" })
        {
            await _authSessionService.RemoveAllRefreshSessionsAsync(user.UserId, clientType);
            await _authSessionService.BumpTokenVersionAsync(user.UserId, clientType);
        }

        var currentClientType = (User.FindFirst("clientType")?.Value ?? string.Empty).Trim().ToLowerInvariant();
        if (currentClientType is not "admin" and not "desktop")
        {
            currentClientType = "desktop";
        }

        // 签发用**重读回来的那条记录**，不是进函数时的快照。
        //
        // 上面那次重读只拿来判了「还启用吗」，签发却仍拿旧快照——于是管理员在这期间
        // 把这个账号降级（ADMIN → 普通），新令牌照样带着旧的 ADMIN 角色，而它的
        // tokenVersion 是刚推上去的最新版，校验一路放行：一次自助改密把并发的降级
        // 抵消掉了。判据读到了对的记录却没用它（predicate-and-wiring-discipline 形状 6）。
        var tokenVersion = await _authSessionService.GetTokenVersionAsync(user.UserId, currentClientType);
        var (sessionKey, refreshToken) = await _authSessionService.CreateRefreshSessionAsync(user.UserId, currentClientType);
        var accessToken = _jwtService.GenerateAccessToken(stillActive, currentClientType, sessionKey, tokenVersion);

        _logger.LogInformation("User {UserId} changed password (self-service, clientType={ClientType})",
            user.UserId, currentClientType);

        return Ok(ApiResponse<LoginResponse>.Ok(new LoginResponse
        {
            AccessToken = accessToken,
            RefreshToken = refreshToken,
            SessionKey = sessionKey,
            ClientType = currentClientType,
            ExpiresIn = AccessTokenExpiresInSeconds(),
            // 同理：回给前端的身份也用重读那份，否则界面按旧角色渲染出一套
            // 这个账号已经没有的入口，点进去才被后端拒绝。
            User = new UserInfo
            {
                UserId = stillActive.UserId,
                Username = stillActive.Username,
                DisplayName = stillActive.DisplayName,
                Role = stillActive.Role,
                UserType = stillActive.UserType,
                BotKind = stillActive.BotKind,
                AvatarFileName = stillActive.AvatarFileName,
                AvatarUrl = null
            }
        }));
    }
}

/// <summary>
/// 自助改密请求（凭旧密码）
/// </summary>
public class ChangePasswordRequest
{
    public string CurrentPassword { get; set; } = string.Empty;
    public string NewPassword { get; set; } = string.Empty;
    public string ConfirmPassword { get; set; } = string.Empty;
}

/// <summary>
/// 重置密码请求
/// </summary>
public class ResetPasswordRequest
{
    public string UserId { get; set; } = string.Empty;
    public string NewPassword { get; set; } = string.Empty;
    public string ConfirmPassword { get; set; } = string.Empty;
}

/// <summary>
/// 重置密码响应
/// </summary>
public class ResetPasswordResponse
{
    public string UserId { get; set; } = string.Empty;
    public DateTime ResetAt { get; set; }
}

/// <summary>
/// 密码验证请求
/// </summary>
public class ValidatePasswordRequest
{
    public string Password { get; set; } = string.Empty;
}

/// <summary>
/// 密码验证响应
/// </summary>
public class PasswordValidationResponse
{
    public bool IsValid { get; set; }
    public string? Message { get; set; }
    public int StrengthScore { get; set; }
    public string StrengthLevel { get; set; } = string.Empty;
}
