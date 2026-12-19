using System.Text;
using Microsoft.AspNetCore.Mvc;
using MongoDB.Driver;
using PrdAgent.Api.Extensions;
using PrdAgent.Api.Services;
using PrdAgent.Core.Models;
using PrdAgent.Core.Services;

namespace PrdAgent.Api.Controllers.Api;

public sealed partial class DesignArtifactsController
{
    [HttpGet("/api/quick-creation/source-defaults")]
    public async Task<IActionResult> GetQuickCreationSourceDefaults([FromQuery] QuickCreationSourceRequest request, CancellationToken ct)
    {
        if (!QuickCreationEnabled() || !BrowserFilmEnabled()) return NotFound();
        try
        {
            var (source, text) = await ReadQuickCreationSourceAsync(request, this.GetRequiredUserId(), ct);
            var chars = QuickCreationDuration.CountCharacters([text]);
            var styles = RecommendSourceStyles(text);
            return Ok(ApiResponse<object>.Ok(new
            {
                source, chars, styles, estimate = QuickCreationDuration.Estimate(chars, null),
                aspect = await ReadQuickCreationAspectAsync(this.GetRequiredUserId(), ct),
                contentHash = QuickCreationCatalog.Hash(Encoding.UTF8.GetBytes(text)),
            }));
        }
        catch (DesignKnowledgeSnapshotException error) { return KnowledgeReferenceFailure(error); }
        catch (KeyNotFoundException) { return NotFound(); }
        catch (InvalidOperationException error) { return QuickCreationError(error.Message); }
    }

    [HttpGet("/api/quick-creation/source-jobs")]
    public async Task<IActionResult> GetQuickCreationSourceJobs(
        [FromQuery] string? kind, [FromQuery] string? ids, [FromQuery] string? storeId, CancellationToken ct)
    {
        if (!QuickCreationEnabled() || !BrowserFilmEnabled()) return NotFound();
        if (kind is not ("site" or "kb-entry") || (kind == "kb-entry" && string.IsNullOrWhiteSpace(storeId)))
            return QuickCreationError("请选择来源");
        var requested = (ids ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(id => id.Length <= 128).Distinct(StringComparer.Ordinal).Take(100).ToArray();
        var userId = this.GetRequiredUserId();
        var recent = DateTime.UtcNow.AddDays(-1);
        var filter = Builders<DesignArtifactRun>.Filter;
        var runs = await _db.DesignArtifactRuns.Find(QuickCreationScope() & filter.Where(row => row.UserId == userId
            && row.QuickCreation!.Source != null && row.QuickCreation.Source.Kind == kind
            && row.QuickCreation.Source.StoreId == storeId && requested.Contains(row.QuickCreation.Source.Id)
            && (row.Status == RunStatuses.Queued || row.Status == RunStatuses.Running || row.Status == RunStatuses.Committing
                || row.Status == RunStatuses.Done || row.UpdatedAt >= recent)))
            .SortByDescending(row => row.CreatedAt).ToListAsync(ct);
        var items = new Dictionary<string, object>(StringComparer.Ordinal);
        var latest = runs.DistinctBy(row => row.QuickCreation!.Source!.Id, StringComparer.Ordinal).ToArray();
        var filmSites = await ExistingQuickSitesAsync(latest, ct);
        foreach (var run in latest)
        {
            var siteId = run.QuickCreation!.BrowserFilm ? filmSites.GetValueOrDefault(run.Id)?.Id : run.QuickCreationPublishedSiteId;
            var status = QuickStatus(run);
            var estimate = status == "running" ? await QuickCreationWorkEstimateAsync(run, ct) : null;
            var expectedAt = run.ExecutionStartedAt.HasValue && estimate != null
                ? run.ExecutionStartedAt.Value.AddSeconds(estimate.Seconds) : (DateTime?)null;
            items[run.QuickCreation.Source!.Id] = new
            {
                runId = run.Id, status, expectedAt,
                linked = siteId != null && run.QuickCreationSourceLinkedAt.HasValue,
                siteId,
            };
        }
        return Ok(ApiResponse<object>.Ok(new { items }));
    }

    private async Task<(QuickCreationSource Source, string Text)> ReadQuickCreationSourceAsync(
        QuickCreationSourceRequest request, string userId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(request.Id) || request.Id.Length > 128)
            throw new InvalidOperationException("请选择要生成视频的网页或知识库文档");
        if (request.Kind == "site" && string.IsNullOrEmpty(request.StoreId))
        {
            var site = await _sites.GetByIdAsync(request.Id, userId, ct);
            if (site == null || site.OwnerUserId != userId || site.IsCodeVideo)
                throw new KeyNotFoundException();
            var entry = await _sites.GetRevisionEntryHtmlAsync(site.Id, userId, ct);
            var text = QuickCreationSiteText.Extract(entry.Html);
            if (GetQuickCreationTextError(text) != null)
                throw new InvalidOperationException("网页里没有读取到正文，请选择有可读文字的网页");
            return (new QuickCreationSource("site", site.Id, site.Title), text);
        }
        if (request.Kind == "kb-entry" && !string.IsNullOrWhiteSpace(request.StoreId))
        {
            var sources = await _knowledgeSnapshots.ResolveAsync(userId,
                [new DesignKnowledgeReferenceIdentity(request.Id, request.StoreId)], ct);
            var source = sources.Single();
            if (GetQuickCreationTextError(source.Content) != null)
                throw new InvalidOperationException("文档里没有可读文字，请检查原文");
            return (new QuickCreationSource("kb-entry", source.EntryId, source.Title, source.StoreId), source.Content);
        }
        throw new InvalidOperationException("请选择要生成视频的网页或知识库文档");
    }

    internal static object[] RecommendSourceStyles(string text)
    {
        var report = new[] { "统计", "进展", "公告", "数据", "同比", "增长" }.Any(word => text.Contains(word, StringComparison.Ordinal));
        var story = new[] { "故事", "回忆", "从前", "童年" }.Any(word => text.Contains(word, StringComparison.Ordinal));
        var options = new List<(string Id, string Reason)>
        {
            ("sketchnote", "把段落和要点变成可跟随的视觉笔记"),
            ("watercolor", "用柔和画面串起正文的叙述和转折"),
            ("caption-news", "让关键信息随配音逐条出现"),
        };
        var priority = story ? 1 : report ? 2 : 0;
        return options.OrderByDescending(option => option == options[priority])
            .Select(option => QuickCreationCatalog.Find(option.Id) is { } template
                ? new { templateId = template.Id, template.Name, template.PosterUrl, reason = option.Reason } : null)
            .Where(option => option != null).Cast<object>().ToArray();
    }
}

public sealed record QuickCreationSourceRequest(string? Kind, string? Id, string? StoreId = null, string? ContentHash = null);
