using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.WebUtilities;
using MongoDB.Bson;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Authentication;
using PrdAgent.Api.Services;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Deployment;
using PrdAgent.Infrastructure.Security;

namespace PrdAgent.Api.Controllers.Api;

/// <summary>
/// MAP 管理员进入 LLM Gateway 的一次性登录入口。
/// MAP access token 不离开当前系统；跨系统只传递 60 秒、单次消费的随机授权码。
/// </summary>
[ApiController]
[Route("api/llm-gateway/sso")]
[Authorize]
public sealed class LlmGatewaySsoController : ControllerBase
{
    private static readonly TimeSpan TicketLifetime = TimeSpan.FromSeconds(60);
    private const string TicketCollectionName = "llmgw_map_sso_tickets";
    private readonly MongoDbContext _db;
    private readonly LlmGatewayDataContext _gatewayData;
    private readonly IConfiguration _configuration;
    private readonly IAdminPermissionService _permissionService;

    public LlmGatewaySsoController(
        MongoDbContext db,
        LlmGatewayDataContext gatewayData,
        IConfiguration configuration,
        IAdminPermissionService permissionService)
    {
        _db = db;
        _gatewayData = gatewayData;
        _configuration = configuration;
        _permissionService = permissionService;
    }

    [HttpPost("ticket")]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiResponse<object>), StatusCodes.Status403Forbidden)]
    public async Task<IActionResult> CreateTicket(CancellationToken ct)
    {
        // 只接受 MAP 管理后台真人会话。Agent/API key 即使绑定了管理员用户，也不能签发浏览器 SSO。
        if (FederatedConsoleSessionPolicy.IsSynthetic(User))
        {
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail(
                    "SYNTHETIC_SESSION_FEDERATION_FORBIDDEN",
                    "合成测试会话不能进入外部控制台，请使用真人管理员会话登录"));
        }
        var preview = MapPreviewGrant.Scope(_configuration["CDS_PROJECT_ID"], _configuration[PlatformEntrypoints.PreviewUrlKey]);
        if (!FederatedConsoleSessionPolicy.TryGetGatewayAccess(HttpContext, preview, DateTime.UtcNow, out var grant))
        {
            if (FederatedConsoleSessionPolicy.IsCdsLogin(User))
                return StatusCode(StatusCodes.Status403Forbidden, preview is null
                    ? ApiResponse<object>.Fail("MAP_GATEWAY_PREVIEW_REQUIRED", "当前预览缺少网关配置，请联系项目管理员检查预览入口。")
                    : ApiResponse<object>.Fail("MAP_CDS_SESSION_INVALID", "无法确认当前 CDS 登录状态，请重新一键登录后重试。"));
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail("MAP_SSO_BROWSER_SESSION_REQUIRED", "请使用 MAP 管理后台登录后再打开模型网关"));
        }

        var isRoot = string.Equals(User.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal);
        var userId = this.GetRequiredUserId();
        User? user = null;
        if (!isRoot && userId.Length > 0)
        {
            user = await _db.Users.Find(x => x.UserId == userId).FirstOrDefaultAsync(ct);
        }

        IReadOnlyList<string> effectivePermissions = Array.Empty<string>();
        if (!isRoot && user is not null && user.Status == UserStatus.Active && user.UserType == UserType.Human)
        {
            effectivePermissions = await _permissionService.GetEffectivePermissionsAsync(user.UserId, false, ct);
        }

        if (!isRoot && (!LlmGatewayConsoleAccessPolicy.CanEnter(user, effectivePermissions)
            || (grant is not null && user!.MustResetPassword)))
        {
            return StatusCode(StatusCodes.Status403Forbidden,
                ApiResponse<object>.Fail(
                    "LLM_GATEWAY_ACCESS_REQUIRED",
                    "当前账号没有模型网关权限，请让管理员在用户管理的后台权限中授予“模型网关”权限"));
        }

        string? sourceCheck = null;
        if (grant is not null)
        {
            if (HttpContext.Features.Get<CdsSsoSessions.VerifiedLogin>() is not { } verified
                || User.FindFirst("role")?.Value is not { Length: > 0 } role
                || !int.TryParse(User.FindFirst("tv")?.Value, out var version) || version < 1)
                return Unauthorized();
            sourceCheck = HttpContext.RequestServices.GetRequiredService<CdsSsoSessions>()
                .ProtectGatewayCheck(verified, role, version);
        }
        var (code, expiresAt) = await IssueAsync(_gatewayData.Database, user, isRoot, grant, sourceCheck, ct);

        // 前端只会把 code 放进受控 Gateway 地址的 fragment，静态服务器和 Referer 都不会收到明文。
        return Ok(ApiResponse<object>.Ok(new
        {
            code,
            expiresAt = expiresAt.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
            console = ResolveConsoleTarget(),
        }));
    }

    // Both entry points use the same short-lived, single-use console ticket. A
    // preview grant must always carry a server-only live session check.
    internal static async Task<(string Code, DateTime ExpiresAt)> IssueAsync(IMongoDatabase gatewayDatabase,
        User? user, bool isRoot, MapPreviewGrant? grant, string? sourceCheck, CancellationToken ct)
    {
        if ((grant is not null && (isRoot || string.IsNullOrWhiteSpace(sourceCheck)))
            || (grant is null && sourceCheck is not null) || (!isRoot && user is null))
            throw new InvalidOperationException("Invalid gateway session context.");
        var effectiveUserId = isRoot ? "root" : user!.UserId;
        var effectiveUsername = isRoot ? "root" : user!.Username;
        var effectiveDisplayName = isRoot ? "ROOT" : user!.DisplayName;
        var now = DateTime.UtcNow;
        var expiresAt = now.Add(TicketLifetime);
        var code = WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(32));
        var codeHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(code))).ToLowerInvariant();

        var tickets = gatewayDatabase.GetCollection<BsonDocument>(TicketCollectionName);
        var ticket = new BsonDocument
        {
            { "_id", Guid.NewGuid().ToString("N") },
            { "CodeHash", codeHash },
            { "Purpose", "map-console-login" },
            { "Audience", "llmgw-console" },
            { "MapUserId", effectiveUserId },
            { "MapUsername", effectiveUsername },
            { "MapDisplayName", effectiveDisplayName },
            { "MapRole", UserRole.ADMIN.ToString() },
            { "MapIsRoot", isRoot },
            { "State", "issued" },
            { "CreatedAt", now },
            { "ExpiresAt", expiresAt },
            { "ConsumedAt", BsonNull.Value },
        };
        if (grant is not null)
        {
            grant.ApplyTo(ticket);
            ticket[MapPreviewGrant.CheckField] = sourceCheck!;
        }
        expiresAt = ticket["ExpiresAt"].ToUniversalTime();
        await tickets.InsertOneAsync(ticket, cancellationToken: ct);

        return (code, expiresAt);
    }

    /// <summary>
    /// 票据要送去哪个控制台——由**服务端**回答，前端不再按 hostname 自己拼域名。
    ///
    /// 四种结果各自明确（根 CLAUDE.md 规则 #11：预览地址只能来自平台，禁止本地推算）：
    ///   ① 表里有这一项           → CDS 已发布独立控制台入口，直接去；
    ///   ② 表里没有这一项         → 该部署确实没有这个入口（控制台服务未部署，或改了子域声明），
    ///                              如实告知而不是拼一个不存在的域名；
    ///   ③ 预览环境但没有表       → 跑着旧版 CDS（入口下发是 2026-07-29 才加的能力）。此时
    ///                              「有没有入口」是未知，既不能断言没发布，也不能自己推算
    ///                              ——如实说未知，并指出 CDS 更新后自愈；
    ///   ④ 非预览、也没有表       → 正式环境，控制台与本站同源，前端走 /llmgw/。
    /// </summary>
    private object ResolveConsoleTarget()
    {
        var baseUrl = PlatformEntrypoints.ResolveGatewayConsoleBaseUrl(_configuration);
        if (baseUrl is not null)
        {
            return new { baseUrl, unavailableReason = (string?)null };
        }

        if (PlatformEntrypoints.HasEntrypointTable(_configuration))
        {
            return new
            {
                baseUrl = (string?)null,
                // 不要再把原因归到「分支名太长」：命名子域现在会截断 + 摘要压进 DNS 上限，
                // 而子域本身受 ≤40 字符校验，长分支已不会因此丢入口。此时真实原因是
                // 控制台服务没部署或子域声明变了 —— 让人去改短分支名重发是个救不回来的建议。
                unavailableReason = "本环境没有独立的模型网关控制台入口：该服务可能未部署，或其子域声明与平台记录不一致。请在部署面板确认控制台服务状态，或在正式域名上打开。",
            };
        }

        if (DeploymentAuthority.IsCdsBranchPreview(_configuration))
        {
            return new
            {
                baseUrl = (string?)null,
                unavailableReason = "当前预览环境的平台尚未下发入口表（CDS 版本早于该能力），无法确定模型网关控制台地址。CDS 更新后本入口会自动恢复；在此之前请在正式域名上打开。",
            };
        }

        return new { baseUrl = (string?)null, unavailableReason = (string?)null };
    }
}
