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
        ("AccountSafety", "Prepare") => "account.prepare",
        ("Lab", "Impersonate") => "account.switch",
        ("Auth", "EndView") => "account.exit",
        ("Users", "BulkDeleteUsers") => "account.remove",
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
        if (view != null && action == null)
        {
            // New or unclassified endpoints are not granted to a viewing session.
            if (read && endpoint?.ControllerName is "Authz" or "Dashboard" or "UserPreferences" or "Menus")
            {
                await next(http);
                return;
            }
            action = "view.blocked";
        }
        if (action == null)
        {
            await next(http);
            return;
        }

        var exit = action == "account.exit" && view != null;
        var identity = await AuditSessions.ResolveAsync(http, cache);
        var permission = scanner.GetRequiredPermission(http.Request.Path.Value ?? "", http.Request.Method) ?? "authenticated";
        var id = (http.Request.RouteValues["userId"] ?? http.Request.RouteValues["key"] ??
            http.Request.RouteValues["documentId"] ?? http.Request.RouteValues["collectionName"] ??
            http.Request.RouteValues["appName"])?.ToString();
        if (!AccountChanges.ValidId(id)) id = null;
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

        try
        {
            await ledger.AppendAsync(request, http.RequestAborted);
        }
        catch (LedgerUnavailableException)
        {
            // Losing the audit service must never stop a user from revoking a grant.
            if (exit)
            {
                await cache.RemoveAsync(AuditSessions.GrantKey(http.User.FindFirst("sessionKey")!.Value));
                log.LogCritical("View grant ended without a ledger receipt {OperationId}", request.OperationId);
                await Reject(http, 503, "查看身份已退出，审计暂时不可用。请重新登录。");
                return;
            }
            await Reject(http, 503, "审计暂不可用，操作未执行。请稍后再试。");
            return;
        }

        var outcome = "exception";
        string? before = null;
        try
        {
            if (!exit && (identity.Source != "map" || view != null))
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
