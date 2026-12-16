using System.Text.Json;
using AngleSharp.Html.Parser;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;

namespace PrdAgent.Api.Services;

/// <summary>只读托管站点的正文，打包单页的外层是加载器，正文在 JSON 编码的内页中。</summary>
internal static class QuickCreationSiteText
{
    private const string Unreadable = "这个打包网页没有可读取的正文。请在快速创作里粘贴正文，或上传原稿再生成视频。";

    internal static string Extract(string html)
    {
        if (!html.Contains("__bundler/", StringComparison.OrdinalIgnoreCase))
            return HostedSiteRevisionRules.ExtractVisibleText(html);

        // 只解析已授权的入口文件。禁止执行脚本、读取清单内的资源或访问外部地址。
        var parser = new HtmlParser(new HtmlParserOptions { IsScripting = false });
        using var outer = parser.ParseDocument(html);
        var sections = outer.Scripts.Where(script =>
            script.GetAttribute("type")?.Trim().StartsWith("__bundler/", StringComparison.OrdinalIgnoreCase) == true).ToList();
        if (sections.Count == 0) return HostedSiteRevisionRules.ExtractVisibleText(html);

        var templates = sections.Where(script =>
            string.Equals(script.GetAttribute("type")?.Trim(), "__bundler/template", StringComparison.OrdinalIgnoreCase)).ToList();
        if (templates.Count != 1 || templates[0].HasAttribute("src"))
            throw new InvalidOperationException(Unreadable);

        string? page;
        try { page = JsonSerializer.Deserialize<string>(templates[0].TextContent); }
        catch (JsonException) { throw new InvalidOperationException(Unreadable); }
        if (string.IsNullOrWhiteSpace(page)) throw new InvalidOperationException(Unreadable);
        using var inner = parser.ParseDocument(page);
        if (inner.Body == null || inner.Scripts.Any(script =>
            script.GetAttribute("type")?.Trim().StartsWith("__bundler/", StringComparison.OrdinalIgnoreCase) == true))
            throw new InvalidOperationException(Unreadable);
        var text = HostedSiteRevisionRules.ExtractVisibleText(inner.Body.InnerHtml);
        if (!text.Any(char.IsLetterOrDigit)) throw new InvalidOperationException(Unreadable);
        return text;
    }

    // 仅识别旧版在打包页生成失败时存下的加载提示。正常重排、断点和单幕修改沿用冻结的原稿。
    internal static bool NeedsRepair(DesignArtifactRun run) =>
        run.Status == RunStatuses.Error && run.QuickCreation is { Source.Kind: "site", Revision: null }
        && (run.RuntimeFailure?.Code ?? run.LifecycleFailureCode) == "design_output_missing"
        && run.BrowserFilmCheckpoint == null && run.UploadedSources is [{ Content: { } text }]
        && text.Contains("Loading", StringComparison.OrdinalIgnoreCase)
        && text.Contains("unpack", StringComparison.OrdinalIgnoreCase)
        && text.Contains("bundle", StringComparison.OrdinalIgnoreCase);

    internal static string Repair(DesignArtifactRun run, HostedSiteEditableEntry entry)
    {
        if (entry.Site.Id != run.QuickCreation?.Source?.Id || entry.Site.OwnerUserId != run.UserId || entry.Site.IsCodeVideo)
            throw new KeyNotFoundException();
        if (entry.ContentVersion > run.CreatedAt
            || HostedSiteRevisionRules.ExtractVisibleText(entry.Html) != run.UploadedSources!.Single().Content)
            throw new InvalidOperationException("来源网页已更新。请从网页托管重新打开「生成视频」，确认新内容再制作。");
        return Extract(entry.Html);
    }
}
