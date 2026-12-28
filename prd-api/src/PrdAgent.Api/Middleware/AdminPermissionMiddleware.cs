using System.IdentityModel.Tokens.Jwt;
using System.Linq;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Api.Models;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Api.Mcp;

namespace PrdAgent.Api.Middleware;

/// <summary>
/// 管理后台权限中间件：基于反射扫描结果自动映射"接口路径 + HTTP 方法"到 permission key。
/// 通过 IAdminControllerScanner 在启动时扫描所有标记了 [AdminController] 属性的 Controller，
/// 然后在运行时根据请求路径查找对应的权限要求。
/// </summary>
public sealed class AdminPermissionMiddleware
{
    private const string DefectAgentShareScope = "defect-agent:share";
    private const string DefectAgentSharePathPrefix = "/api/defect-agent/share/view/";

    private readonly RequestDelegate _next;
    private readonly ILogger<AdminPermissionMiddleware> _logger;
    private readonly IAdminControllerScanner _scanner;
    private readonly JsonSerializerOptions _jsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    public AdminPermissionMiddleware(
        RequestDelegate next,
        ILogger<AdminPermissionMiddleware> logger,
        IAdminControllerScanner scanner)
    {
        _next = next;
        _logger = logger;
        _scanner = scanner;
    }

    /// <summary>
    /// 判断是否具有超级权限（root 账户或 AI 超级访问模式）
    /// </summary>
    private static bool IsRoot(HttpContext ctx)
    {
        // 方式 1：root 破窗账户
        if (string.Equals(ctx.User?.FindFirst("isRoot")?.Value, "1", StringComparison.Ordinal))
            return true;

        // 方式 2：AI 超级访问密钥
        if (string.Equals(ctx.User?.FindFirst(Authentication.AiAccessKeyAuthenticationHandler.ClaimTypeIsAiSuperAccess)?.Value, "1", StringComparison.Ordinal))
            return true;

        return false;
    }

    /// <summary>
    /// AgentApiKey scope 授权：scope "a:b"（冒号）满足 admin 权限 "a.b"（点分）。
    /// 让持 document-store:write scope 的最小权限 M2M Key 能写文档空间，
    /// 无需 admin 账户权限位、无需 AI 超级密钥。精确等值匹配，不跨资源泄漏。
    /// 约定：写蕴含读 —— "{res}:write" 同时满足 "{res}.read"（写入流程通常要先读，
    /// 避免推荐的 write key 在 GET 上 403；仍不跨资源）。
    /// </summary>
    private static bool HasScopeGrant(HttpContext ctx, string requiredPermission)
    {
        var scopes = ctx.User?.FindAll("scope");
        if (scopes == null) return false;
        foreach (var c in scopes)
        {
            var perm = c.Value.Replace(':', '.');
            if (string.Equals(perm, requiredPermission, StringComparison.OrdinalIgnoreCase))
                return true;
            // 写蕴含读：{res}.write 满足 {res}.read
            if (perm.EndsWith(".write", StringComparison.OrdinalIgnoreCase)
                && requiredPermission.EndsWith(".read", StringComparison.OrdinalIgnoreCase)
                && string.Equals(perm[..^6], requiredPermission[..^5], StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    // 分享期限和范围由 MCP 使用会核查私有资料的开放端点。
    private static bool UsesNativeShareSettings(PathString path, string method)
    {
        if (!path.StartsWithSegments("/api/web-pages/shares", StringComparison.OrdinalIgnoreCase, out var remaining))
            return false;

        var parts = (remaining.Value ?? string.Empty).Trim('/').Split('/');
        return parts[0].Length > 0 && ((HttpMethods.IsPatch(method) && parts.Length == 1)
            || (HttpMethods.IsPost(method) && parts.Length == 2
                && string.Equals(parts[1], "renew", StringComparison.OrdinalIgnoreCase)));
    }

    internal static bool HasVerifiedPermission(HttpContext context, string permission, IReadOnlyCollection<string>? effectivePermissions = null)
    {
        var user = context.User;
        if (user.Identity?.IsAuthenticated != true) return false;
        if (user.HasClaim("authType", "agent-apikey")) return HasScopeGrant(context, permission);
        var permissions = effectivePermissions ?? user.FindAll("permissions").Select(claim => claim.Value).ToArray();
        return IsRoot(context) || permissions.Contains(AdminPermissionCatalog.Super)
            || (permissions.Contains(AdminPermissionCatalog.Access) && permissions.Contains(permission));
    }

    // 只给登记的指派和项目管理操作授予管理权限。其它缺陷路径仍须逐项验证，
    // 不能把管理员客户端整体提升为 owner 或 AI 特权身份。
    internal static bool HasDefectManagementGrant(HttpContext context)
    {
        if (!context.User.HasClaim("authType", "agent-apikey")
            || !context.User.HasClaim("scope", McpCapabilityCatalog.ScopeDefectManage)) return false;
        var route = context.GetEndpoint()?.Metadata
            .GetMetadata<Microsoft.AspNetCore.Mvc.Controllers.ControllerActionDescriptor>()?.AttributeRouteInfo?.Template;
        return McpBuiltinTools.MatchRouteTemplate(context.Request.Method, route)?.RequiredScope
            == McpCapabilityCatalog.ScopeDefectManage;
    }

    internal static bool HasDefectShareScopeGrant(
        IEnumerable<string> scopes,
        string requiredPermission,
        string path,
        string method)
    {
        if (!string.Equals(requiredPermission, AdminPermissionCatalog.DefectAgentUse, StringComparison.OrdinalIgnoreCase))
            return false;

        if (!scopes.Contains(DefectAgentShareScope, StringComparer.OrdinalIgnoreCase))
            return false;

        if (!path.StartsWith(DefectAgentSharePathPrefix, StringComparison.OrdinalIgnoreCase))
            return false;

        var suffix = path[DefectAgentSharePathPrefix.Length..].Trim('/');
        if (string.IsNullOrWhiteSpace(suffix))
            return false;

        var parts = suffix.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (HttpMethods.IsGet(method))
            return parts.Length == 1;

        if (!HttpMethods.IsPost(method) || parts.Length != 2)
            return false;

        return string.Equals(parts[1], "comments", StringComparison.OrdinalIgnoreCase)
               || string.Equals(parts[1], "report", StringComparison.OrdinalIgnoreCase)
               || string.Equals(parts[1], "fix-status", StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasDefectShareScopeGrant(HttpContext ctx, string requiredPermission, string path, string method)
    {
        var scopes = ctx.User?.FindAll("scope").Select(c => c.Value);
        return scopes != null && HasDefectShareScopeGrant(scopes, requiredPermission, path, method);
    }

    private static void InjectBoundUserId(HttpContext context)
    {
        var boundUserId = context.User.FindFirst("boundUserId")?.Value;
        if (!string.IsNullOrEmpty(boundUserId)
            && context.User.Identity is System.Security.Claims.ClaimsIdentity idAgent
            && idAgent.FindFirst(JwtRegisteredClaimNames.Sub) == null)
        {
            idAgent.AddClaim(new System.Security.Claims.Claim(JwtRegisteredClaimNames.Sub, boundUserId));
            idAgent.AddClaim(new System.Security.Claims.Claim(System.Security.Claims.ClaimTypes.NameIdentifier, boundUserId));
        }
    }

    public async Task Invoke(HttpContext context, IAdminPermissionService permissionService)
    {
        // OpenDesign 运行时数据面由控制器用短期票据自鉴权，不能先被 AdminController 的
        // 裸路径前缀误判为管理接口。这里只放行四条已知数据面路由及其既定方法；其他
        // [AllowAnonymous] 端点、近似路径和额外后缀仍完整经过管理权限判定。
        if (IsDesignArtifactRuntimeDataPlaneRequest(context))
        {
            await _next(context);
            return;
        }

        var path = context.Request.Path.Value ?? string.Empty;
        var method = context.Request.Method;

        // 普通接口的破坏性操作由共用判据拦截。
        //
        // 【位置】必须排在「这条路要不要 admin 权限」**之前**。上一版写在下面的 isAgentKey
        // 分支里，而那整段在 `required == null` 早退之后 —— 没有 [AdminController] 标记的
        // 控制器扫描器给不出 required，请求在门开之前就走掉了。
        //
        // 开放层和网页托管管理接口分别执行各自的 scope 与对象权限检查。
        var isAgentKey = string.Equals(context.User?.FindFirst("authType")?.Value, "agent-apikey", StringComparison.Ordinal);
        if (isAgentKey
            && !McpDestructiveActions.IsCuratedOpenApiPath(path)
            && !McpDestructiveActions.IsHostedSiteManagementPath(path)
            && McpDestructiveActions.IsDestructiveRequest(method, path))
        {
            var dip = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            _logger.LogWarning("[403] AgentApiKey 破坏性动作被挡 - Path: {Path}, Method: {Method}, IP: {IP}",
                path, method, dip);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            var blocked = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                "当前智能体密钥无法调用此操作，请从 MAP 对应页面操作。");
            await context.Response.WriteAsync(JsonSerializer.Serialize(blocked, _jsonOptions));
            return;
        }

        if (isAgentKey
            && context.User!.HasClaim(Authentication.ApiKeyAuthenticationHandler.ReadOnlyClaim, "1"))
        {
            var matchedRoute = context.GetEndpoint()?.Metadata
                .GetMetadata<Microsoft.AspNetCore.Mvc.Controllers.ControllerActionDescriptor>()?.AttributeRouteInfo?.Template;
            var isGatewayLoopback = context.RequestServices
                .GetService<Services.Mcp.McpLoopbackSignal>()?.IsGatewayContinuation(context.Request) == true;
            if (!McpDestructiveActions.IsAllowedDirectReadOnlyRequest(method, path, matchedRoute, isGatewayLoopback))
            {
                var rip = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
                _logger.LogWarning("[403] AgentApiKey 仅只读模式拦截 - Path: {Path}, Method: {Method}, IP: {IP}",
                    path, method, rip);
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                context.Response.ContentType = "application/json; charset=utf-8";
                var blocked = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                    "当前客户端为仅只读模式，仅允许访问已登记的只读开放接口，已拦截该操作。如需调整，请在智能体接入台修改权限。");
                await context.Response.WriteAsync(JsonSerializer.Serialize(blocked, _jsonOptions));
                return;
            }
        }

        if (isAgentKey
            && context.User!.HasClaim(Authentication.ApiKeyAuthenticationHandler.BlockDestructiveClaim, "1")
            && McpDestructiveActions.IsBlockedUnderNoDelete(method, path))
        {
            var ndip = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            _logger.LogWarning("[403] AgentApiKey 防破坏保护拦截 - Path: {Path}, Method: {Method}, IP: {IP}",
                path, method, ndip);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            var blocked = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                "当前客户端已开启防破坏保护（禁删除），已拦截此删除、撤销或公开覆盖操作。如需放行，请在智能体接入台调整该客户端权限。");
            await context.Response.WriteAsync(JsonSerializer.Serialize(blocked, _jsonOptions));
            return;
        }

        if (isAgentKey && UsesNativeShareSettings(context.Request.Path, method))
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            var response = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                "请用 map_web_update_share 或 map_web_renew_share 管理分享设置");
            await context.Response.WriteAsync(JsonSerializer.Serialize(response, _jsonOptions));
            return;
        }

        // 使用扫描器获取所需权限
        var required = _scanner.GetRequiredPermission(path, method);

        if (required == null)
        {
            await _next(context);
            return;
        }

        // 管理后台默认还要求已登录（Controller 侧也有 [Authorize]，这里做个保险兜底）
        if (context.User?.Identity?.IsAuthenticated != true)
        {
            var clientIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            var authHeader = context.Request.Headers.Authorization.FirstOrDefault();
            var hasToken = !string.IsNullOrWhiteSpace(authHeader);
            _logger.LogWarning("[401] 管理后台未登录访问 - Path: {Path}, Method: {Method}, IP: {IP}, HasToken: {HasToken}, RequiredPermission: {Permission}",
                path, method, clientIp, hasToken, required);

            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/json; charset=utf-8";
            var payload = ApiResponse<object>.Fail(ErrorCodes.UNAUTHORIZED, "未授权");
            await context.Response.WriteAsync(JsonSerializer.Serialize(payload, _jsonOptions));
            return;
        }

        // AgentApiKey 走"纯 scope"授权，保证最小权限：M2M Key 命中匹配 scope 才放行，
        // 且【绝不】继承 owner 的 admin 权限/root（否则 root 名下的 scoped key 等于全权，最小权限失效）。
        // scope "a:b"（冒号）精确满足 admin 权限 "a.b"（点分），不跨资源泄漏。
        if (isAgentKey)
        {
            var moduleAllowsWrite = !string.Equals(required, AdminPermissionCatalog.WebPagesWrite, StringComparison.OrdinalIgnoreCase)
                || McpDestructiveActions.IsHostedSiteManagementPath(path)
                || context.User.HasClaim(Authentication.ApiKeyAuthenticationHandler.DesignWriteClaim, "1");
            if ((moduleAllowsWrite && HasScopeGrant(context, required))
                || (required == AdminPermissionCatalog.DefectAgentUse && HasDefectManagementGrant(context))
                || HasDefectShareScopeGrant(context, required, path, method))
            {
                // 仅在通过 scope 门禁后，才把 owner 身份(sub)注入到本次请求的 principal，
                // 让 scope 门禁内的 AdminController（如 document-store）的 GetRequiredUserId() 可用。
                // 这样 owner 身份不会泄漏到任意 [Authorize] 用户端点（P1 安全修复）。
                InjectBoundUserId(context);
                await _next(context);
                return;
            }
            var ip = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            _logger.LogWarning("[403] AgentApiKey scope 不足 - Path: {Path}, Method: {Method}, IP: {IP}, Required: {Required}",
                path, method, ip, required);
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            var denied = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED,
                $"此接口要求 scope: {required.Replace('.', ':')}。当前 AgentApiKey 未授权该范围。");
            await context.Response.WriteAsync(JsonSerializer.Serialize(denied, _jsonOptions));
            return;
        }

        var userId = context.User.FindFirst(JwtRegisteredClaimNames.Sub)?.Value ?? string.Empty;
        var isRoot = IsRoot(context);

        var perms = await permissionService.GetEffectivePermissionsAsync(userId, isRoot);
        var productRequest = required.StartsWith("product-agent.", StringComparison.Ordinal)
            && context.Request.Path.StartsWithSegments("/api/product", StringComparison.OrdinalIgnoreCase);
        var activeColleague = context.User.FindFirst("authType") == null
            && perms.Contains(ProductPermissionRules.OpenAccess);
        var productCollaborator = productRequest && activeColleague;
        string? productKnowledgeStoreId = null;
        if (activeColleague && (required is AdminPermissionCatalog.DocumentStoreRead or AdminPermissionCatalog.DocumentStoreWrite))
            productKnowledgeStoreId = await FindProductKnowledgeStoreIdAsync(context);
        var productKnowledgeCollaborator = productKnowledgeStoreId != null;
        if (productKnowledgeCollaborator)
            context.Items[ProductKnowledgeCollaborationKey] = productKnowledgeStoreId;
        if (productCollaborator)
        {
            // 产品协作权限只注入本次请求。评审使用共享数据，沿用平台已有的跨人查看和管理权限。
            perms = perms.Concat(new[] {
                AdminPermissionCatalog.ProductAgentUse,
                AdminPermissionCatalog.ProductAgentManage,
                AdminPermissionCatalog.ProductAgentAdmin,
            }).Distinct().ToArray();
        }
        if (productRequest && perms.Contains(ProductPermissionRules.MapAdmin)
            && context.Request.Path.StartsWithSegments("/api/product/review", StringComparison.OrdinalIgnoreCase))
        {
            perms = perms.Concat(new[] {
                AdminPermissionCatalog.ReviewAgentUse,
                AdminPermissionCatalog.ReviewAgentViewAll,
                AdminPermissionCatalog.ReviewAgentManage,
                AdminPermissionCatalog.ReviewAgentAppealReview,
            }).Distinct().ToArray();
        }

        var has = productCollaborator || productKnowledgeCollaborator || perms.Contains(AdminPermissionCatalog.Super) ||
                  perms.Contains(required) ||
                  (perms.Contains(AdminPermissionCatalog.ProductAgentVersionApply)
                   && ProductVersionApplyRoutePolicy.Allows(path, method, required));

        // 所有权限都必须先具备 access 权限（除了 root/super）
        if (!productCollaborator && !productKnowledgeCollaborator && !isRoot &&
            !perms.Contains(AdminPermissionCatalog.Super) &&
            !perms.Contains(AdminPermissionCatalog.Access))
        {
            has = false;
        }

        // 将有效权限注入 User claims，供下游 Controller 中的 HasPermission() 使用
        var identity = context.User.Identity as System.Security.Claims.ClaimsIdentity;
        if (identity != null)
        {
            if (productRequest || productKnowledgeCollaborator)
                foreach (var stale in identity.FindAll("permissions").ToList()) identity.RemoveClaim(stale);
            foreach (var p in perms)
            {
                identity.AddClaim(new System.Security.Claims.Claim("permissions", p));
            }
        }

        if (!has)
        {
            var clientIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            _logger.LogWarning("[403] 管理后台权限不足 - Path: {Path}, Method: {Method}, IP: {IP}, UserId: {UserId}, RequiredPermission: {Required}, UserPermissions: [{Permissions}]",
                path, method, clientIp, userId, required, string.Join(", ", perms));

            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            context.Response.ContentType = "application/json; charset=utf-8";
            var payload = ApiResponse<object>.Fail(ErrorCodes.PERMISSION_DENIED, "无权限");
            await context.Response.WriteAsync(JsonSerializer.Serialize(payload, _jsonOptions));
            return;
        }

        await _next(context);
    }

    internal static readonly object ProductKnowledgeCollaborationKey = new();

    private static async Task<string?> FindProductKnowledgeStoreIdAsync(HttpContext context)
    {
        var request = context.Request;
        if (!request.Path.StartsWithSegments("/api/document-store", StringComparison.OrdinalIgnoreCase, out var relative))
            return null;

        var parts = (relative.Value ?? "").Trim('/').Split('/');
        if (parts.Length is < 2 or > 3 || string.IsNullOrWhiteSpace(parts[1])) return null;
        var subresource = parts.Length == 3 ? parts[2].ToLowerInvariant() : "";
        var method = request.Method;
        var isStore = parts[0].Equals("stores", StringComparison.OrdinalIgnoreCase);
        var isEntry = parts[0].Equals("entries", StringComparison.OrdinalIgnoreCase);
        var allowed = isStore
            ? (HttpMethods.IsGet(method) && subresource is "" or "entries")
                || (HttpMethods.IsPut(method) && subresource == "")
                || (HttpMethods.IsPost(method) && subresource is "entries" or "folders" or "upload")
            : isEntry && ((HttpMethods.IsGet(method) && subresource is "" or "content" or "download")
                || (HttpMethods.IsPut(method) && subresource is "" or "move" or "content")
                || (HttpMethods.IsDelete(method) && subresource == "")
                || (HttpMethods.IsPost(method) && subresource == "replace"));
        if (!allowed) return null;

        var db = context.RequestServices.GetRequiredService<MongoDbContext>();
        var ct = context.RequestAborted;
        var storeId = isStore ? parts[1] : await db.DocumentEntries.Find(x => x.Id == parts[1])
            .Project(x => x.StoreId).FirstOrDefaultAsync(ct);
        if (string.IsNullOrEmpty(storeId)) return null;
        return await db.Products.Find(x => !x.IsDeleted && x.KnowledgeStoreId == storeId).AnyAsync(ct)
            ? storeId : null;
    }

    internal static bool IsDesignArtifactRuntimeDataPlaneRequest(HttpContext context)
    {
        if (context.GetEndpoint()?.Metadata.GetMetadata<IAllowAnonymous>() == null)
            return false;

        var path = context.Request.Path.Value;
        if (string.IsNullOrEmpty(path))
            return false;

        const string prefix = "/api/design-artifacts/runtime/";
        if (!path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return false;

        var remainder = path[prefix.Length..];
        var runIdSeparator = remainder.IndexOf('/');
        if (runIdSeparator <= 0 || runIdSeparator == remainder.Length - 1)
            return false;

        var operationPath = remainder[(runIdSeparator + 1)..];
        // 这份清单必须与 DesignArtifactRuntimeController 的路由逐条对齐：漏一条，那条就会落回
        // 父级 /api/design-artifacts 的管理员门，在 run 级模型票据被校验之前先 401。
        // `llm/v1/responses` 曾经漏掉（Codex P1，2026-09-15），而 OpenDesign 的 Codex 运行时
        // 正是 wire_api = "responses"——于是每一次真实模型调用都失败。
        // 防再漏一条的守卫：DesignArtifactRuntimeDataPlaneBypassTests 反射控制器路由逐条比对。
        return (HttpMethods.IsGet(context.Request.Method)
                && (string.Equals(operationPath, "workspace/input", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(operationPath, "workspace/film-notes", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(operationPath, "llm/v1/models", StringComparison.OrdinalIgnoreCase)))
               || (HttpMethods.IsPost(context.Request.Method)
                   && (string.Equals(operationPath, "workspace/result", StringComparison.OrdinalIgnoreCase)
                       || string.Equals(operationPath, "workspace/preview", StringComparison.OrdinalIgnoreCase)
                       || string.Equals(operationPath, "workspace/film-notes", StringComparison.OrdinalIgnoreCase)
                       || string.Equals(operationPath, "workspace/corrections", StringComparison.OrdinalIgnoreCase)
                       || string.Equals(operationPath, "llm/v1/chat/completions", StringComparison.OrdinalIgnoreCase)
                       || string.Equals(operationPath, "llm/v1/responses", StringComparison.OrdinalIgnoreCase)));
    }
}
