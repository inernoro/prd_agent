using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Tests.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class QuickCreationShowcaseTests
{
    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task ListsPublishedOwnAndSharedTeamFilmsWithoutListingPrivateOrTrialFilms()
    {
        await using var fixture = await RunMongoFixture.CreateAsync("quick_creation_showcase");
        var runs = new[]
        {
            Film("own-published", "viewer", published: true),
            Film("own-unpublished", "viewer"),
            Film("team-shared", "colleague", published: true, team: "viewer-team"),
            Film("team-private", "colleague", published: true),
            Film("other-team", "colleague", published: true, team: "other-team"),
            Film("trial", "viewer", published: true, trial: true),
        };
        await fixture.Db.DesignArtifactRuns.InsertManyAsync(runs);

        var teams = new Mock<ITeamService>(MockBehavior.Strict);
        var ct = CancellationToken.None;
        var membership = new List<string> { "viewer-team" };
        teams.Setup(service => service.GetMyTeamIdsAsync("viewer", ct)).ReturnsAsync(() => membership);
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DesignRuntime:QuickCreation:Enabled"] = "true",
        }).Build();
        var controller = new DesignArtifactsController(
            fixture.Db, null!, null!, null!, null!, null!, null!, configuration, null!)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "viewer")], "test")),
                },
            },
        };

        async Task<string[]> ListedIds(string scope)
        {
            var result = Assert.IsType<OkObjectResult>(await controller.ListQuickCreationAssets(scope, teams.Object, ct, "video"));
            var json = JsonSerializer.SerializeToElement(result.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            return json.GetProperty("data").GetProperty("items").EnumerateArray()
                .Select(item => item.GetProperty("runId").GetString()!).Order().ToArray();
        }

        Assert.Equal(new[] { "own-published", "team-shared" }, await ListedIds("showcase"));
        Assert.Equal(new[] { "own-published", "own-unpublished" }, await ListedIds("mine"));
        Assert.Equal(new[] { "team-shared" }, await ListedIds("team"));
        membership.Clear();
        Assert.Equal(new[] { "own-published" }, await ListedIds("showcase"));
    }

    private static DesignArtifactRun Film(string id, string owner, bool published = false,
        string? team = null, bool trial = false) => new()
    {
        Id = id,
        Title = id,
        UserId = owner,
        Status = RunStatuses.Done,
        ArtifactType = DesignArtifactTypes.CodeFilm,
        QuickCreation = new QuickCreationInput { TemplateId = "sketchnote", BrowserFilm = true, Trial = trial },
        QuickCreationVideoHomeAt = published ? DateTime.UtcNow : null,
        QuickCreationVideoHomeTeamId = team,
    };
}
