using System.Text;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;

namespace PrdAgent.Api.Services;

/// <summary>教学分支复用托管站点、快速创作的取材逻辑，以及网页托管的合集、访问统计和撤销。</summary>
public sealed class TeachingPublishing(MongoDbContext db, IHostedSiteService sites, IHostedSitePrivateSourceGate gate)
{
    private static async Task<HostedSite> VerifyAsync(IHostedSiteService sites, string owner, TeachingArtifact item)
    {
        var site = await sites.GetByIdAsync(item.SiteId, owner);
        if (site == null || site.OwnerUserId != owner || item.ContentVersion == null ||
            site.ContentVersion != item.ContentVersion || site.PublishedRevisionId != item.RevisionId)
            throw new TeachingPublicationException("托管内容已经变化，请检查原网页后重新生成。");
        return site;
    }

    public async Task CheckSourceAsync(EmergenceTeaching lesson)
    {
        var page = lesson.Artifacts.Last(a => a.Kind == "host");
        await VerifyAsync(sites, lesson.TeacherId, page);
        if (lesson.Turns.LastOrDefault()?.Step == "tutorial" && lesson.Artifacts.LastOrDefault(a => a.Kind == "video") is { } film)
            await VerifyAsync(sites, lesson.TeacherId, film);
    }

    public async Task<TeachingArtifact> SaveAsync(EmergenceTeaching lesson, string kind, string title, string html)
    {
        if (kind is not ("host" or "video" or "tutorial") || string.IsNullOrWhiteSpace(html) ||
            string.IsNullOrWhiteSpace(title) || string.IsNullOrEmpty(lesson.RequestId) || lesson.RevokedAt != null ||
            kind == "host" && html != lesson.Source.Html)
            throw new TeachingPublicationException("请核对交接版本与当前创作任务。");

        if (kind != "host") await CheckSourceAsync(lesson);
        var version = 1 + lesson.Artifacts.Count(a => a.Kind == kind);
        var reference = $"teaching:{lesson.Id}:{lesson.RequestId}";
        var label = kind switch { "video" => QuickCreationHostingWorker.VideoTag, "tutorial" => "图文教程", _ => "练习网页" };
        var film = kind == "video";
        var site = await sites.CreateFromHtmlIdempotentAsync(lesson.TeacherId, Encoding.UTF8.GetBytes(html),
            "index.html", title.Trim(), $"来自涌现 · {lesson.NodeTitle} · 设计 V{lesson.Source.Version}",
            "涌现教学", [label], film ? "quick-creation" : "emergence", film ? "code-film:" + reference : reference);
        if (site.OwnerUserId != lesson.TeacherId || site.PublishedRevisionId != null)
            throw new TeachingPublicationException("请确认托管站点仍是原来的版本。");

        // 读取站点上实际发布的入口。后续教学工作器收到原始可操作的成品和快速创作读出的正文。
        string? text = null;
        if (kind == "host")
        {
            var stored = await sites.GetRevisionEntryHtmlAsync(site.Id, lesson.TeacherId);
            if (stored.Site.OwnerUserId != lesson.TeacherId)
                throw new TeachingPublicationException("请确认托管站点的归属。");
            text = QuickCreationSiteText.Extract(stored.Html);
            if (text.Length > 20000) text = text[..20000];
        }
        return new TeachingArtifact
        {
            Kind = kind, SiteId = site.Id, Title = site.Title, Html = html, Url = site.SiteUrl, Version = version,
            RevisionId = site.PublishedRevisionId, ContentVersion = site.ContentVersion, SourceText = text
        };
    }

    public async Task<TeachingShare> ShareAsync(EmergenceTeaching lesson, string password)
    {
        if (lesson.RevokedAt != null || password.Trim().Length is < 6 or > 64)
            throw new TeachingPublicationException("请确认讲师授权并设置分享密码。");
        var selected = new[] { "tutorial", "video", "host" }.Select(k => lesson.Artifacts.Last(a => a.Kind == k)).ToList();
        var ids = selected.Select(a => a.SiteId).ToList();
        if (ids.Distinct().Count() != 3 || !await sites.CanCreateShareAsync(ids, lesson.TeacherId))
            throw new TeachingPublicationException("请检查这三份作品的分享权限。");
        var members = new List<HostedSite>();
        foreach (var item in selected) members.Add(await VerifyAsync(sites, lesson.TeacherId, item));
        var decision = await gate.EnforceForSitesAsync(members, HostedSitePrivateSourceActions.ShareCreate,
            lesson.TeacherId, null, CancellationToken.None);
        if (!decision.Allowed) throw new TeachingPublicationException("合集含未获授权的资料，请先核对来源。");

        // 先设主文档再对外激活，让首次访问的学员知道从哪一步开始。
        var created = await sites.CreateShareAsync(lesson.TeacherId, lesson.TeacherName, null, ids, "collection",
            lesson.Source.Title + " · 培训合集", "先读图文教程，回看教学短片，再打开练习网页独立操作。", password, 7,
            forceNew: true, visibility: "owner-only");
        var activated = false;
        try
        {
            var result = await db.WebPageShareLinks.UpdateOneAsync(
                s => s.Id == created.Id && s.CreatedBy == lesson.TeacherId && !s.IsRevoked,
                Builders<WebPageShareLink>.Update.Set(s => s.MainSiteId, selected[0].SiteId));
            if (result.MatchedCount != 1) throw new TeachingPublicationException("合集已变化，请重新确认分享。");
            foreach (var item in selected) await VerifyAsync(sites, lesson.TeacherId, item);
            var updated = await sites.UpdateShareSettingsAsync(created.Id, lesson.TeacherId, "public", null);
            if (!updated.Ok) throw new TeachingPublicationException("合集还未开放，请检查分享范围后重试。");
            activated = true;
            return ToShare(created);
        }
        finally
        {
            if (!activated) await sites.RevokeShareAsync(created.Id, lesson.TeacherId, "教学合集未成功启用");
        }
    }

    public async Task RevokeAsync(EmergenceTeaching lesson)
    {
        if (lesson.Share is not { } share) return;
        if (!await sites.RevokeShareAsync(share.Id, lesson.TeacherId, "涌现教学分支停止分享") &&
            await ReadShareAsync(lesson) is { Active: true })
            throw new TeachingPublicationException("分享链接仍然有效，请再次停止分享。");
    }

    public async Task<TeachingShare?> ReadShareAsync(EmergenceTeaching lesson)
    {
        if (lesson.Share is not { } share) return null;
        var stored = await db.WebPageShareLinks.Find(x => x.Id == share.Id && x.CreatedBy == lesson.TeacherId).FirstOrDefaultAsync();
        return stored == null ? new TeachingShare { Id = share.Id, Views = share.Views } : ToShare(stored);
    }

    private static TeachingShare ToShare(WebPageShareLink link)
    {
        var active = !link.IsRevoked && (link.ExpiresAt is null || link.ExpiresAt > DateTime.UtcNow);
        return new TeachingShare
        {
            Id = link.Id, Active = active, Views = (int)Math.Clamp(link.ViewCount, 0, int.MaxValue),
            // 目录和成员使用同一个分享路由。访客翻页不会因切换路由而丢失本次密码验证。
            Url = active ? $"/s/wp/{link.Token}" : ""
        };
    }
}

public sealed class TeachingPublicationException(string message) : InvalidOperationException(message);
