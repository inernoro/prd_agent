using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class QuickCreationProjectTests
{
    private static readonly QuickCreationProject Origin = new(Guid.NewGuid().ToString("N"), "review", "ride.html", null);
    private static readonly ProjectDraftView Draft = new("ride", "base", "review",
        [new("ride.html", "diff", "<main>骑行</main>"), new("theme.css", "diff")], null, null, null);

    [Theory]
    [InlineData(true, true)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public void WorksProjectionRendersWithMongoAndDoesNotQueryComputedSiteFields(bool cover, bool web)
    {
        var fields = DesignArtifactsController.QuickSiteFields(cover, web).Render(new RenderArgs<HostedSite>(
            BsonSerializer.SerializerRegistry.GetSerializer<HostedSite>(), BsonSerializer.SerializerRegistry));
        Assert.True(fields.Contains("_id") && fields.Contains("OwnerUserId") && fields.Contains("SourceRef"));
        Assert.Equal(cover, fields.Contains("CoverImageUrl"));
        Assert.Equal(cover && web, fields.Contains("SiteUrl"));
        Assert.Equal(cover && web, fields.Contains("EntryFile"));
        Assert.Equal(cover && web, fields.Contains("Files.Path"));
        Assert.False(fields.Contains("ContentShape") || fields.Contains("Files") || fields.Contains("Files.CosKey"));
    }

    [Fact]
    public void WebCoverUsesOwnedHostedPageAndNeverSubstitutesUnsharedDraftForTeam()
    {
        var run = new DesignArtifactRun { UserId = "author", ArtifactType = DesignArtifactTypes.WebPage,
            Status = RunStatuses.Done, ArtifactSiteId = "draft", QuickCreationPublishedSiteId = "shared" };
        var url = "https://site.example.org/home.html";
        DesignArtifactsController.WebCoverSite? Cover(string viewer, string id, string owner = "author", string? source = null)
            => DesignArtifactsController.WebCover(run, viewer, id, owner, source, url, "home.html", "self-contained-html");

        Assert.Equal("draft", Cover("author", "draft")?.Id);
        Assert.Equal("shared", Cover("team", "shared")?.Id);
        Assert.Null(Cover("team", "draft"));
        Assert.Null(Cover("author", "draft", "different"));
        Assert.Null(Cover("author", "draft", source: "code-film:123"));
        run.QuickCreationPublishedSiteId = null;
        Assert.Null(DesignArtifactsController.CoverSiteId(run, "team"));
        Assert.Null(Cover("team", "draft"));
        run.Status = RunStatuses.Running;
        Assert.Null(Cover("author", "draft"));
        run.Status = RunStatuses.Done;
        url = "javascript:alert(1)";
        Assert.Null(Cover("author", "draft"));
        url = "https://site.example.org/home.html";
        run.ArtifactType = DesignArtifactTypes.CodeFilm;
        Assert.Null(Cover("author", "draft"));
    }

    [Fact]
    public void OnlyMatchOwnedCurrentPage()
    {
        Assert.Equal(Origin, DesignArtifactsController.ResolveQuickProject(Origin, Draft));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin, null));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin with { Revision = "previous" }, Draft));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin with { Path = "theme.css" }, Draft));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin, Draft with { Recovering = true }));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin, Draft with { ExecutionStatus = "running" }));
    }

    [Fact]
    public void PublishedPageSurvivesCleanWorkspaceAndRoundTrip()
    {
        var approved = Draft with { Files = [], Commit = "sha", ApprovedPages = [new("ride.html", "<main>已提交</main>")] };
        var source = Origin with { Commit = "sha" };
        Assert.Null(DesignArtifactsController.ResolveQuickProject(Origin, approved));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(source, approved with { Commit = "next" }));
        Assert.Null(DesignArtifactsController.ResolveQuickProject(source, approved with { ApprovedPages = null }));
        var project = DesignArtifactsController.ResolveQuickProject(source, approved);
        var input = new QuickCreationInput { Project = project };
        Assert.Equal(source, BsonSerializer.Deserialize<QuickCreationInput>(input.ToBson()).Project);
        Assert.Null(BsonSerializer.Deserialize<QuickCreationInput>(new BsonDocument()).Project);
    }
}
