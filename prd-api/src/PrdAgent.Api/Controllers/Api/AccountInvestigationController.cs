using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Services.AccountAudit;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Controllers.Api;

// POST keeps the name out of URLs. This prefix is more specific than /users/safety.
// No grant, confirmation, change service or write credential is passed to the investigator.
[ApiController]
[Authorize]
[Route("api/users/safety/investigate")]
[AdminController("users", AdminPermissionCatalog.UsersRead, WritePermission = AdminPermissionCatalog.AccountAuditRead)]
public sealed class AccountInvestigationController(MongoDbContext db, IAccountLedger ledger) : ControllerBase
{
    public sealed record Inquiry(string? Question = null, string? TargetId = null, string? EventId = null);

    [HttpPost]
    [RequestSizeLimit(2048)]
    public async Task<IActionResult> Investigate([FromBody] Inquiry input, CancellationToken ct)
    {
        var audit = HttpContext.Features.Get<AccountAuditEvent>();
        if (audit?.Action != "account.investigate" || audit.Identity.Source != "map" ||
            !(User.HasClaim("permissions", AdminPermissionCatalog.Super) ||
              (User.HasClaim("permissions", AdminPermissionCatalog.AccountAuditRead) &&
               User.HasClaim("permissions", AdminPermissionCatalog.UsersRead))))
            return StatusCode(403, ApiResponse<object>.Fail("PERMISSION_DENIED", "请使用有用户读取和审计权限的本人账号。"));

        var subject = AccountInvestigator.Subject(input.Question);
        if ((input.TargetId == null ? subject == null || input.EventId != null :
                input.Question != null || !AccountChanges.ValidId(input.TargetId)) ||
            (input.EventId != null && !Guid.TryParseExact(input.EventId, "N", out _)))
            return BadRequest(ApiResponse<object>.Fail("INVALID_INPUT", "请输入完整账号名称、用户 ID 或账号消失的问题。"));

        var filter = Builders<User>.Filter;
        var query = input.TargetId != null ? filter.Eq(u => u.UserId, input.TargetId)
            : filter.Eq(u => u.DisplayName, subject!) | filter.Eq(u => u.Username, subject!) | filter.Eq(u => u.UserId, subject!);
        var projection = Builders<User>.Projection.Expression(u => new {
            u.UserId, u.AccountRevision, u.Removal, u.Status, u.PendingAccountAudit
        });
        var matches = await db.Users.Find(query).Limit(2).Project(projection).ToListAsync(ct);
        if (matches.Count > 1)
            return Conflict(ApiResponse<object>.Fail("AMBIGUOUS_ACCOUNT", "有同名账号，请从移除记录选中具体账号再调查。"));

        var match = matches.SingleOrDefault();
        var target = match?.UserId ?? input.TargetId;
        if (target == null || !AccountChanges.ValidId(target))
            return NotFound(ApiResponse<object>.Fail("ACCOUNT_UNKNOWN", "没有唯一匹配，无法据此判断是否被移除。请从移除记录调查。"));
        // Fail closed before returning any evidence. Do not store the question or the display name.
        await ledger.AppendAsync(audit.Child("lookup", "requested", target), ct);
        var agent = new AccountInvestigator(ledger);
        var report = await agent.TraceAsync(target, input.EventId, match?.Removal?.OperationId, match?.AccountRevision,
            match?.Status.ToString(), match?.PendingAccountAudit != null, ct);
        if (report == null)
            return Conflict(ApiResponse<object>.Fail("EVENT_MISMATCH", "在已查记录中无法确认该事件是此账号的移除结果，请核对事件和目标。"));
        // Do not let a concurrent restore, new removal or rename turn an old receipt into current advice.
        var current = await db.Users.Find(query).Limit(2).Project(projection).ToListAsync(ct);
        if (!matches.SequenceEqual(current))
            return Conflict(ApiResponse<object>.Fail("ACCOUNT_CHANGED", "调查期间账号状态已变化，请重新调查。"));
        return Ok(ApiResponse<InvestigationReport>.Ok(report));
    }
}
