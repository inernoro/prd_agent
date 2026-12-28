using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

public partial class DocumentStoreController
{
    // 仅当前登录用户可以查看或管理自己的知识库记忆。分享和代理调用都不能代读代写。
    [HttpGet("entries/ask-memory")]
    public async Task<IActionResult> ReadAskMemory(CancellationToken ct)
    {
        if (User.FindFirst("authType") != null) return Forbid();
        Response.Headers.CacheControl = "private, no-store";
        return AskMemoryView(await MyAskProfileAsync(ct));
    }

    public sealed record AskMemoryChange(long Revision, string Action, string? Question = null,
        bool? Enabled = null, string? Id = null, string? Focus = null);

    [HttpPost("entries/ask-memory")]
    public async Task<IActionResult> ChangeAskMemory([FromBody] AskMemoryChange change, CancellationToken ct)
    {
        if (User.FindFirst("authType") != null) return Forbid();
        Response.Headers.CacheControl = "private, no-store";
        var profile = await MyAskProfileAsync(ct);
        IActionResult Stale() => Conflict(ApiResponse<object>.Fail("MEMORY_CHANGED", "记忆已变化，请刷新后再操作。"));
        // 迟到的回复不能恢复已删除的项目，也不能绕过在另一窗口关闭记忆的决定。
        if (profile.Revision != change.Revision)
            return change.Action == "learn" ? AskMemoryView(profile) : Stale();
        switch (change.Action)
        {
            case "learn" when !string.IsNullOrWhiteSpace(change.Question) || !string.IsNullOrWhiteSpace(change.Focus):
                if (!DocumentAskMemoryRules.Learn(profile, change.Question, change.Focus)) return AskMemoryView(profile);
                break;
            case "enable" when change.Enabled.HasValue:
                profile.Enabled = change.Enabled.Value;
                break;
            case "remove" when !string.IsNullOrWhiteSpace(change.Id):
                profile.Items.RemoveAll(item => item.Id == change.Id);
                break;
            case "clear":
                profile.Items.Clear();
                break;
            default:
                return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "请选择要更新的记忆或设置。"));
        }

        profile.Revision++;
        try
        {
            var write = await _db.DocumentAskProfiles.ReplaceOneAsync(
                p => p.Id == profile.Id && p.Revision == change.Revision,
                profile, new ReplaceOptions { IsUpsert = change.Revision == 0 }, ct);
            if (write.MatchedCount == 0 && write.UpsertedId == null) return Stale();
        }
        catch (MongoWriteException e) when (e.WriteError?.Category == ServerErrorCategory.DuplicateKey)
        {
            return Stale();
        }
        return AskMemoryView(profile);
    }

    private async Task<DocumentAskProfile> MyAskProfileAsync(CancellationToken ct)
    {
        var id = GetUserId();
        return await _db.DocumentAskProfiles.Find(p => p.Id == id).FirstOrDefaultAsync(ct)
               ?? new DocumentAskProfile { Id = id };
    }

    private IActionResult AskMemoryView(DocumentAskProfile profile) =>
        Ok(ApiResponse<object>.Ok(new { profile.Enabled, profile.Revision, profile.Items }));
}
