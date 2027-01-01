using Microsoft.AspNetCore.Mvc.Controllers;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services.AccountAudit;

// Runs after authentication (including the policy's additional schemes) and before
// AdminPermissionMiddleware, so a rejected admin operation also has a receipt.
public sealed class AccountAuditMiddleware(RequestDelegate next, ILogger<AccountAuditMiddleware> log)
{
    public static string? ActionFor(string? controller, string? action, bool read) => (controller, action) switch
    {
        ("AccountSafety", "Restore") => AccountChanges.Restore,
        ("AccountSafety", "Query") => "account.query",
        ("AccountInvestigation", "Investigate") => "account.investigate",
        ("AccountSafety", "Prepare") => "account.prepare",
        ("Lab", "Impersonate") => "account.switch",
        ("Auth", "EndView") => "account.exit",
        ("Auth", "EndSession") => "account.logout",
        ("Users", "BulkDeleteUsers") => "account.remove",
        ("Users", "UpdateLoginPage") => LoginPolicyChanges.Action,
        ("Users", "InitializeUsers") or ("Data", "PurgeUsers") => "account.purge",
        ("Users", "UpdateStatus" or "UpdateRole" or "UpdatePassword" or "UnlockEmergencyPassword"
            or "UnlockUser" or "UpdateMiduoSsoConfig" or "ImportMiduoSsoBindings") => "users." + action,
        ("Data", "Purge") => "data.purge",
        ("DataMigration", "DeleteCollection" or "DeleteDocument" or "DeleteAppData") => "data." + action,
        ("AuthOps" or "UserAuthz" or "SystemRoles", _) when !read => controller + "." + action,
        _ => null
    };

    private static Task Reject(HttpContext http, int code, string message)
    {
        http.Response.StatusCode = code;
        return http.Response.WriteAsJsonAsync(ApiResponse<object>.Fail(
            code == 503 ? "AUDIT_UNAVAILABLE" : "INDEPENDENT_LOGIN_REQUIRED", message));
    }

    public async Task InvokeAsync(HttpContext http, IAccountLedger ledger, ICacheManager cache,
        IAdminControllerScanner scanner, MongoDbContext db)
    {
        var endpoint = http.GetEndpoint()?.Metadata.GetMetadata<ControllerActionDescriptor>();
        var read = HttpMethods.IsGet(http.Request.Method) || HttpMethods.IsHead(http.Request.Method);
        var action = ActionFor(endpoint?.ControllerName, endpoint?.ActionName, read);
        var view = http.Features.Get<ViewGrant>();
        var viewingRead = false;
        if (view != null && action == null)
        {
            viewingRead = read && endpoint?.ControllerTypeInfo.Namespace == typeof(Controllers.Api.AuthzController).Namespace &&
                ((endpoint?.ControllerName, endpoint?.ActionName) switch
            {
                ("Authz", "Me" or "Catalog" or "MenuCatalog") or ("UserPreferences", "GetPreferences")
                    or ("Groups", "GetGroups" or "GetGroup" or "GetMembers")
                    or ("Stats", "GetOverview" or "GetMessageTrend") => true,
                _ => false
            });
            action = viewingRead ? $"view.{endpoint!.ControllerName}.{endpoint.ActionName}" : "view.blocked";
        }
        if (action == null)
        {
            await next(http);
            return;
        }

        var identity = await AuditSessions.ResolveAsync(http, cache);
        var exit = action == "account.exit" && identity.Source == AuditSessions.View && view != null ||
            action == "account.logout" && identity.Source == "map";
        var permission = AccountChanges.Required(action) ?? (action is "account.query" or "account.investigate"
            ? AdminPermissionCatalog.AccountAuditRead
            : scanner.GetRequiredPermission(http.Request.Path.Value ?? "", http.Request.Method) ?? "authenticated");
        var id = (http.Request.RouteValues["userId"] ?? http.Request.RouteValues["groupId"] ?? http.Request.RouteValues["key"] ??
            http.Request.RouteValues["documentId"] ?? http.Request.RouteValues["collectionName"] ??
            http.Request.RouteValues["appName"])?.ToString();
        if (!AccountChanges.ValidId(id)) id = null;
        if (action == LoginPolicyChanges.Action)
            id = http.RequestServices.GetRequiredService<LoginPolicyChanges>().Target;
        var header = http.Request.Headers["X-Account-Operation"].ToString();
        var plan = Guid.TryParseExact(header, "N", out _)
            ? await cache.GetAsync<AccountPlan>(AccountChanges.PlanKey(header)) : null;
        if (plan != null && (plan.Identity != identity || plan.Action != action || plan.ExpiresAt <= DateTime.UtcNow))
            plan = null;
        if (plan != null) http.Features.Set(plan);
        var request = new AccountAuditEvent(AccountAuditEvent.NewId(), plan?.OperationId ?? AccountAuditEvent.NewId(),
            plan?.ParentId, http.Items["RequestId"]?.ToString() ?? AccountAuditEvent.NewId(),
            DateTime.UtcNow, identity, action, "request", "received", permission, id);
        http.Features.Set(request);
        http.Response.Headers["X-Account-Operation"] = request.OperationId;
        http.Response.Headers.CacheControl = "no-store";

        // Revoking one's own session must not wait for a remote service or the
        // browser's deadline. These two endpoints only remove the verified grant.
        if (!exit)
        {
            try
            {
                await ledger.AppendAsync(request, http.RequestAborted);
            }
            catch (LedgerUnavailableException)
            {
                await Reject(http, 503, "审计暂不可用，操作未执行。请稍后再试。");
                return;
            }
        }

        var outcome = "exception";
        string? before = null;
        try
        {
            if (!exit && !(viewingRead && identity.Source == AuditSessions.View) &&
                (identity.Source != "map" || view != null))
            {
                outcome = "denied";
                await Reject(http, 403, "此操作需要本人直接登录 MAP。查看身份不能执行，请退出后重新登录。");
                return;
            }
            if (id != null && action.StartsWith("users.", StringComparison.Ordinal))
                before = await StateAsync(db, id);

            await next(http);
            outcome = http.Response.StatusCode switch
            {
                >= 500 => "error",
                >= 400 => "denied",
                _ when http.Features.Get<ChangeReceipt>() is { } receipt &&
                    receipt.Items.Any(i => i.Result is "unconfirmed" or "pending") => "unconfirmed",
                >= 200 and < 300 => "accepted",
                _ => "unknown"
            };
        }
        catch (LedgerUnavailableException) when (!http.Response.HasStarted)
        {
            outcome = "unconfirmed";
            await Reject(http, 503, "未取得审计回执，请先查操作记录，再决定是否重试。");
        }
        finally
        {
            if (outcome != "accepted" || action is "account.remove" or "account.restore" or "account.switch")
                log.LogWarning("Account operation {Action} {Result} {OperationId}", action, outcome, request.OperationId);
            try
            {
                if (exit) await ledger.AppendAsync(request, CancellationToken.None);
                var after = before == null ? null : await StateAsync(db, id!);
                await ledger.AppendAsync(request.Child("response", outcome, id, before, after), CancellationToken.None);
            }
            catch (Exception ex)
            {
                // The receiver independently alerts on unclosed requests. Do not label
                // a lost HTTP receipt as a rollback of a successful MongoDB change.
                log.LogCritical("Unclosed account operation {OperationId} {Reason}", request.OperationId, ex.GetType().Name);
            }
        }
    }

    private static async Task<string> StateAsync(MongoDbContext db, string id)
    {
        var user = await db.Users.Find(u => u.UserId == id).FirstOrDefaultAsync();
        return user == null ? "missing" : AccountChanges.State(user);
    }
}

// Capture policy rejections before the controller runs. Never derive a subject
// from a rejected credential, and preserve the original 401/403 response.
public sealed class AccountPolicyDenialMiddleware(RequestDelegate next, ILogger<AccountPolicyDenialMiddleware> logger)
{
    public async Task InvokeAsync(HttpContext http, IAccountLedger ledger)
    {
        await next(http);
        if (http.Response.StatusCode is not (401 or 403) || http.Features.Get<AccountAuditEvent>() != null) return;
        var endpoint = http.GetEndpoint()?.Metadata.GetMetadata<ControllerActionDescriptor>();
        var action = AccountAuditMiddleware.ActionFor(endpoint?.ControllerName, endpoint?.ActionName,
            HttpMethods.IsGet(http.Request.Method) || HttpMethods.IsHead(http.Request.Method));
        if (action == null) return;
        var id = http.Request.RouteValues["userId"]?.ToString();
        var denial = new AccountAuditEvent(AccountAuditEvent.NewId(), AccountAuditEvent.NewId(), null,
            http.Items["RequestId"]?.ToString() ?? AccountAuditEvent.NewId(), DateTime.UtcNow,
            new("unknown", "unknown", "unverified", "unknown"), action, "policy", "denied",
            "authenticated", AccountChanges.ValidId(id) ? id : null);
        try { await ledger.AppendAsync(denial, CancellationToken.None); }
        catch (LedgerUnavailableException)
        {
            logger.LogCritical("Could not record authorization denial {OperationId}", denial.OperationId);
        }
    }
}
