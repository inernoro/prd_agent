using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services;

namespace PrdAgent.Api.Controllers.Api;

public sealed partial class HostedSiteEditsController
{
    private async Task<IActionResult> WithReaderQuestions(string siteId, Func<string, string, Task<IActionResult>> action, CancellationToken ct)
    {
        var user = this.GetRequiredUserId();
        var site = await _sites.GetByIdAsync(siteId, user, ct);
        if (site == null || !await _sites.CanEditSiteAsync(site, user, ct))
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可编辑的网页。"));
        return await action(user, "web/" + site.Id);
    }

    [HttpGet("reader-checks")]
    public Task<IActionResult> ListReaderChecks(string siteId, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(siteId, (user, scope) => checks.List(user, scope, ct), ct);

    [HttpPut("reader-checks")]
    public Task<IActionResult> SaveReaderCheck(string siteId, [FromBody] SaveReaderQuestion body, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(siteId, (user, scope) => checks.Save(user, scope, body, ct), ct);

    [HttpDelete("reader-checks/{id}")]
    public Task<IActionResult> RemoveReaderCheck(string siteId, string id, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(siteId, (user, scope) => checks.Remove(user, scope, id, ct), ct);

    [HttpPost("reader-checks/run")]
    public async Task<IActionResult> RunReaderCheck(string siteId, [FromBody] ReaderCheckRequest body, [FromServices] ReaderCheckService checks, CancellationToken ct)
    {
        var user = this.GetRequiredUserId();
        // 与真正发布共用可编辑入口及定点替换逻辑，试问不创建版本。
        HostedSiteEditableEntry current;
        string html;
        try
        {
            current = await _sites.GetEditableEntryHtmlAsync(siteId, user, ct);
            if (body.Version != null && current.ContentVersion != body.Version) return ReaderCheckService.Changed();
            html = current.Html;
            if (body.RevisionId != null)
            {
                var revision = await _revisions.GetAsync(siteId, body.RevisionId, user, ct);
                if (revision?.Status != HostedSiteRevisionStatuses.Draft || revision.BasedOnContentVersion != current.ContentVersion)
                    return ReaderCheckService.Changed();
                if (body.Draft) html = revision.Html;
            }
            else if (body.Draft)
            {
                if (body.Version == null) return ReaderCheckService.Changed();
                html = SiteTextChanges.Replace(html, new SiteTextChange(current.ContentVersion, body.Offset, body.Original, body.Replacement, null));
            }
        }
        catch (KeyNotFoundException) { return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可编辑的网页。")); }
        catch (InvalidOperationException ex) { return Conflict(ApiResponse<object>.Fail("READER_VERSION_CHANGED", ex.Message)); }
        return await checks.Run(user, "web/" + siteId, body.QuestionId, AppCallerRegistry.Admin.WebHosting.Ask,
            SiteContentSnapshotService.HtmlToPlainText(html), current.ContentVersion, ct);
    }
}

public partial class DocumentStoreController
{
    private async Task<IActionResult> WithReaderQuestions(string entryId, Func<string, string, DocumentEntry, Task<IActionResult>> action)
    {
        var user = GetUserId();
        var (entry, _, error) = await LoadWritableEntryAsync(entryId, user);
        if (error != null) return error;
        if (entry == null || entry.IsFolder || entry.Writing != null)
            return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可编辑的文档。"));
        return await action(user, "doc/" + entry.Id, entry);
    }

    [HttpGet("entries/{entryId}/reader-checks")]
    public Task<IActionResult> ListReaderChecks(string entryId, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(entryId, (user, scope, _) => checks.List(user, scope, ct));

    [HttpPut("entries/{entryId}/reader-checks")]
    public Task<IActionResult> SaveReaderCheck(string entryId, [FromBody] SaveReaderQuestion body, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(entryId, (user, scope, _) => checks.Save(user, scope, body, ct));

    [HttpDelete("entries/{entryId}/reader-checks/{id}")]
    public Task<IActionResult> RemoveReaderCheck(string entryId, string id, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(entryId, (user, scope, _) => checks.Remove(user, scope, id, ct));

    [HttpPost("entries/{entryId}/reader-checks/run")]
    public Task<IActionResult> RunReaderCheck(string entryId, [FromBody] ReaderCheckRequest body, [FromServices] ReaderCheckService checks, CancellationToken ct) =>
        WithReaderQuestions(entryId, async (user, scope, entry) =>
        {
            if (body.Version != null && entry.UpdatedAt != body.Version) return ReaderCheckService.Changed();
            var (_, raw) = await LoadEntryMarkdownAsync(entry);
            if (raw == null) return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, "文档没有可读取的正文。"));
            if (body.Draft)
            {
                if (body.Version == null) return ReaderCheckService.Changed();
                raw = ReaderAnswer.Replace(raw, body.Offset, body.Original, body.Replacement);
                if (raw == null) return ReaderCheckService.Changed();
            }
            var text = Regex.Replace(raw, @"^\s*---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)", "");
            return await checks.Run(user, scope, body.QuestionId, AppCallerRegistry.DocumentStoreAgent.Reprocess.Generate,
                text, entry.UpdatedAt, ct);
        });
}
