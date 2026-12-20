using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Api.Services.Emergence;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using static PrdAgent.Api.Services.Emergence.LivePreviewAccess;

namespace PrdAgent.Api.Controllers.Api;

[ApiController, AllowAnonymous, Route("api/live-preview")]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[RequestSizeLimit(16_384)]
public sealed class LivePreviewController(MongoDbContext db, LiveAudienceStore audienceStore) : ControllerBase
{
    private IActionResult Missing() => NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "预演已结束或链接已更换，请重新扫描大屏上的二维码。"));
    private IActionResult Bad(string text) => BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, text));
    private IActionResult Done(object value) => Ok(ApiResponse<object>.Ok(value));

    [HttpPost]
    public async Task<IActionResult> Open(CancellationToken ct, [FromQuery] bool audience = false)
    {
        if (Scope is not { } scope || !SameSite(HttpContext)) return Missing();
        var room = await CreateAsync(db, scope, ct, audience);
        if (room != null) audienceStore.Remember(room);
        return room == null ? Bad("预演场次已满，请使用已有的会场邀请。") : Done(new { room.Id, room.ExpiresAt });
    }

    [HttpGet("{id}")]
    public async Task<IActionResult> Read(string id, CancellationToken ct, [FromQuery] bool stage = false,
        long? since = null, int? page = null, string? topic = null, string? ideaId = null, int? number = null)
    {
        if (!SameSite(HttpContext)) return Missing();
        var room = await audienceStore.ReadAsync(id, ct);
        if (room == null) return Missing();
        // 投屏同样只持有普通邀请，不获得主持人身份或其他人的任何私人信息。
        return Done(LiveAudienceStore.Project(room, stage ? "" : Visitor(HttpContext, id, true)!, stage,
            null, since, page, topic, ideaId, number));
    }

    [HttpPost("{id}/arrive")]
    public Task<IActionResult> Arrive(string id, CancellationToken ct) => Write(id,
        visitor => new(visitor, AudienceAction.Arrival, AudienceAction.Arrival), (r, _) =>
    {
        r.Arrive(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return null;
    }, ct);

    [HttpPost("{id}/ideas")]
    public Task<IActionResult> Post(string id, [FromBody] EmergenceLiveController.Submission data, CancellationToken ct)
    {
        // 仅在业务校验和额度通过后签发，版本冲突重试沿用同一次授权。
        string? permit = null;
        if (!Guid.TryParse(data.ClientId, out var number)) return Task.FromResult<IActionResult>(Bad("这次发言没有送达，请重试。"));
        return Write(id, visitor => new(visitor, number.ToString("N"), "post", data.Text.Trim(), data.Role, data.IsPublic),
            (r, guest) => r.Post(guest, number.ToString("N"), data.Text.Trim(), data.Role, data.IsPublic), ct,
            async room =>
            {
                if (!data.IsPublic) return;
                permit ??= (await HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>()
                    .AdmitLiveGuestAsync(HttpContext, id, ct)).PermitId;
                room.Ideas[^1].TaskPermitId = permit;
            });
    }

    [HttpPost("{id}/react")]
    public Task<IActionResult> React(string id, [FromBody] EmergenceLiveController.Reaction data, CancellationToken ct) =>
        Write(id, visitor => data.Action is "note" or "echo" && Guid.TryParse(data.ClientId, out var number) ?
            new(visitor, number.ToString("N"), data.Action, data.Text?.Trim() ?? "", IdeaId: data.IdeaId) : null,
            (r, guest) => data.Action is "note" or "echo" && Guid.TryParse(data.ClientId, out var key) ?
            r.React(guest, key.ToString("N"), data.IdeaId, data.Action, data.Text?.Trim() ?? "") : "请登录 MAP 后再接手。", ct);

    private async Task<IActionResult> Write(string id, Func<string, AudienceAction?> action,
        Func<EmergenceLiveRoom, string, string?> change, CancellationToken ct,
        Func<EmergenceLiveRoom, Task>? beforeSave = null)
    {
        if (Visitor(HttpContext, id) is not { } visitor) return Bad("无法保留本次入场，请允许浏览器使用 Cookie，重新扫码。");
        var snapshot = await audienceStore.ReadAsync(id, ct);
        if (snapshot == null) return Missing();
        if (snapshot.Audience)
        {
            var command = action(visitor);
            if (command == null) return Bad("请选择共鸣或补充，接手请先登录 MAP。");
            var result = await audienceStore.SubmitAsync(snapshot, command, !command.IsPublic ? null :
                async () => (await HttpContext.RequestServices.GetRequiredService<TaskAdmissionService>()
                    .AdmitLiveGuestAsync(HttpContext, id, ct)).PermitId, ct);
            return result.Error != null ? Bad(result.Error) : result.View == null ? Missing() : Done(result.View);
        }
        var (view, error) = await UpdateAsync(db, id, visitor, null, room => change(room, visitor), ct, beforeSave);
        return error != null ? Bad(error) : view == null ? Missing() : Done(view);
    }
}
