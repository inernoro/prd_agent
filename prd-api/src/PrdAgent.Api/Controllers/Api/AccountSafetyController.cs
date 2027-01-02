using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Services.AccountAudit;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;

namespace PrdAgent.Api.Controllers.Api;

[ApiController]
[Authorize]
[Route("api/users/safety")]
[AdminController("users", AdminPermissionCatalog.UsersRead, WritePermission = AdminPermissionCatalog.UsersWrite)]
public sealed class AccountSafetyController(AccountChanges changes, IAccountLedger ledger) : ControllerBase
{
    public sealed record PrepareRequest(string Action, string[] UserIds);

    [HttpPost("prepare")]
    public async Task<IActionResult> Prepare([FromBody] PrepareRequest body, CancellationToken ct)
    {
        var request = HttpContext.Features.Get<AccountAuditEvent>();
        if (request == null || request.Identity.Source != "map" || !AccountChanges.Allowed(HttpContext, body.Action))
            return StatusCode(403, ApiResponse<object>.Fail("PERMISSION_DENIED", "没有该账号操作权限。"));
        var review = await changes.PrepareAsync(request, body.Action, body.UserIds, ct);
        return review == null ? BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "请重新选择要操作的账号。"))
            : Ok(ApiResponse<ReviewPlan>.Ok(review));
    }

    [HttpPost("restore")]
    public Task<IActionResult> Restore([FromBody] BulkDeleteUsersRequest body, CancellationToken ct)
        => ConfirmAsync(this, body, AccountChanges.Restore, ct);

    internal static async Task<IActionResult> ConfirmAsync(ControllerBase controller, BulkDeleteUsersRequest body,
        string action, CancellationToken ct)
    {
        var http = controller.HttpContext;
        var request = http.Features.Get<AccountAuditEvent>();
        var plan = http.Features.Get<AccountPlan>();
        if (!AccountChanges.Allowed(http, action) || request == null || request.Action != action)
            return controller.StatusCode(403, ApiResponse<object>.Fail("PERMISSION_DENIED", "没有该账号操作权限。"));
        if (body.UserIds == null || !AccountChanges.Matches(plan, request, body.Confirmation, body.UserIds))
            return controller.Conflict(ApiResponse<object>.Fail("REVIEW_REQUIRED", "确认已失效或名单已变化。请刷新用户管理页面并重新核对。"));
        var result = await http.RequestServices.GetRequiredService<AccountChanges>().ApplyAsync(plan!, request, ct);
        http.Features.Set(result);
        return controller.Ok(ApiResponse<ChangeReceipt>.Ok(result));
    }

    [HttpGet("audit")]
    public async Task<IActionResult> Query([FromQuery] string field = "recent", [FromQuery] string? value = null,
        [FromQuery] int? cursor = null, CancellationToken ct = default)
    {
        if (HttpContext.Features.Get<AccountAuditEvent>()?.Identity.Source != "map" ||
            !(User.HasClaim("permissions", AdminPermissionCatalog.AccountAuditRead) ||
              User.HasClaim("permissions", AdminPermissionCatalog.Super)))
            return StatusCode(403, ApiResponse<object>.Fail("PERMISSION_DENIED", "没有查看账号审计的权限。"));
        value ??= "";
        if (field is not ("recent" or "targetId" or "operationId" or "eventId" or "requestId" or "action"
            or "actorId" or "effectiveId" or "sessionRef" or "grantId") ||
            (field != "recent" && (string.IsNullOrWhiteSpace(value) || value.Length > 128 ||
                value.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or '.' or ':' or '@')))) || cursor < 0)
            return BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "请输入完整的内部编号或操作名。"));
        return Ok(ApiResponse<AuditPage>.Ok(await ledger.ReadAsync(new(field, value, cursor), ct)));
    }
}
