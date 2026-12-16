using System.Net;
using AngleSharp.Html.Parser;
using Microsoft.AspNetCore.Mvc;
using PrdAgent.Api.Extensions;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Controllers.Api;

public sealed record SiteTextChange(DateTime ContentVersion, int Offset, string? Original, string? Replacement,
    string? UndoRevisionId, bool PrepareOnly = false);
internal sealed record SiteTextFragment(int Offset, int Length, string Text);

/// <summary>用 HTML 分词器的源坐标切片，不重排入口文档或覆盖相邻同名文本。</summary>
internal static class SiteTextChanges
{
    public static List<SiteTextFragment> Read(string html)
    {
        var fragments = new List<SiteTextFragment>();
        var excluded = new Stack<string>();
        var parser = new HtmlParser(new HtmlParserOptions
        {
            OnToken = (token, range) =>
            {
                if (token.Type == HtmlTokenType.StartTag && token.Data is
                    "script" or "style" or "template" or "noscript" or "textarea" or "title" or "iframe" or
                    "xmp" or "noembed" or "noframes" or "plaintext" or "svg" or "math")
                    excluded.Push(token.Data);
                if (token.Type == HtmlTokenType.EndTag && excluded.TryPeek(out var tag) && token.Data == tag)
                    excluded.Pop();
                if (excluded.Count != 0 || token.Type != HtmlTokenType.Character || string.IsNullOrWhiteSpace(token.Data)) return;
                var start = range.Start.Position - 1;
                var end = Math.Min(range.End.Position - 1, html.Length);
                if (start < 0 || start >= end) return;
                while (start < end && char.IsWhiteSpace(html[start])) start++;
                while (start < end && char.IsWhiteSpace(html[end - 1])) end--;
                var raw = html[start..end];
                var value = token.Data.Trim();
                // 对畸形 HTML 或无法精确还原的实体保守处理，不猜测偏移。
                if (value.Length is 0 or > 8000 || WebUtility.HtmlDecode(raw).ReplaceLineEndings("\n") != value) return;
                fragments.Add(new SiteTextFragment(start, end - start, value));
            }
        });
        using var document = parser.ParseDocument(html);
        return fragments;
    }

    public static string Replace(string html, SiteTextChange patch)
    {
        if (string.IsNullOrWhiteSpace(patch.Replacement) || patch.Replacement.Length > 8000 ||
            patch.Replacement.Contains('\0') || patch.Replacement.Trim() == patch.Original)
            throw new InvalidOperationException("请填写与原文不同的文字，最多 8000 字。");
        var target = Read(html).FirstOrDefault(f => f.Offset == patch.Offset && f.Text == patch.Original)
            ?? throw new InvalidOperationException("选中的文字已变化，请重新选取。");
        return html[..target.Offset] + WebUtility.HtmlEncode(patch.Replacement.Trim()) + html[(target.Offset + target.Length)..];
    }
}

public sealed partial class HostedSiteEditsController
{
    [HttpGet("text-fragments")]
    public async Task<IActionResult> TextFragments(string siteId, CancellationToken ct)
    {
        try
        {
            var current = await _sites.GetEditableEntryHtmlAsync(siteId, this.GetRequiredUserId(), ct);
            return Ok(ApiResponse<object>.Ok(new
            {
                current.ContentVersion,
                fragments = SiteTextChanges.Read(current.Html).Select(f => new { f.Offset, f.Text }),
            }));
        }
        catch (KeyNotFoundException) { return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可编辑的网页。")); }
        catch (InvalidOperationException ex) { return BadRequest(ApiResponse<object>.Fail(ErrorCodes.INVALID_FORMAT, ex.Message)); }
    }

    [HttpPost("text-change")]
    public async Task<IActionResult> ChangeText(string siteId, [FromBody] SiteTextChange patch)
    {
        var userId = this.GetRequiredUserId();
        var ct = CancellationToken.None;
        try
        {
            var current = await _sites.GetEditableEntryHtmlAsync(siteId, userId, ct);
            if (current.ContentVersion != patch.ContentVersion)
                throw new InvalidOperationException("网页已有新版本，请刷新后重新选取。");
            var parent = await _revisions.EnsureCurrentSnapshotAsync(siteId, userId, current, ct);
            var undo = !string.IsNullOrEmpty(patch.UndoRevisionId);
            string html;
            if (undo)
            {
                if (parent.Id != patch.UndoRevisionId || parent.Runtime != "text-change" || parent.ParentRevisionId == null)
                    throw new InvalidOperationException("网页已有新版本，未覆盖其他修改。");
                var previous = await _revisions.GetAsync(siteId, parent.ParentRevisionId, userId, ct);
                if (previous == null || previous.PublishedContentVersion != parent.BasedOnContentVersion)
                    throw new InvalidOperationException("无法核实替换前的版本，请在版本记录中检查。");
                html = previous.Html;
            }
            else
            {
                html = SiteTextChanges.Replace(current.Html, patch);
            }

            // 沿用版本发布的权限、私有资料检查和基于内容版本的并发保护。撤回也产生新版本。
            var draft = await _revisions.CreateDraftAsync(siteId, userId, html, undo ? "撤回微替换" : "微替换",
                undo ? "text-change-undo" : "text-change", Guid.NewGuid().ToString("N"), parent.Id,
                parent.KnowledgeEntryIds, current.ContentVersion, ct);
            // 新客户端先检查这份草稿的资料来源，再走原有版本发布接口。旧客户端仍受同一发布检查约束。
            if (patch.PrepareOnly)
                return Ok(ApiResponse<object>.Ok(new { draftRevisionId = draft.Id }));
            return await PublishRevision(siteId, draft.Id);
        }
        catch (KeyNotFoundException) { return NotFound(ApiResponse<object>.Fail(ErrorCodes.NOT_FOUND, "找不到可编辑的网页。")); }
        catch (InvalidOperationException ex) { return Conflict(ApiResponse<object>.Fail("REVISION_CONFLICT", ex.Message)); }
    }
}
