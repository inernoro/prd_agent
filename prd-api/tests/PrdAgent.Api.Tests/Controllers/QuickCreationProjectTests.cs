using MongoDB.Bson;
using MongoDB.Bson.Serialization;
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
