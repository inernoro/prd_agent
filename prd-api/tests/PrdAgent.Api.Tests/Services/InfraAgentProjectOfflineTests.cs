using System.Security.Claims;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Service = PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentProjectOfflineTests
{
    private const string Worker = "https://worker.example.org";
    private static readonly string Commit = new('c', 40);
    private static readonly string Revision = new('a', 64);
    private static InfraAgentSession Original() => new()
    {
        Id = "session", ClientApp = "map-cloud-app", UserId = "owner", ConnectionId = "project-own",
        CdsProjectId = "one", CdsSessionId = "cds", ToolPolicy = InfraAgentToolPolicies.CodeWritableConfirm,
        GitRepository = "org/repo", GitRef = "codex/dev", ProjectCommit = Commit, ProjectRevision = Revision,
        ProjectPreviewPath = "lesson.html", ProjectApprovedPages = [new("public/lesson.html", "<h1>七题课</h1>")],
    };

    [Fact]
    public async Task OnlyInteractiveReadMayRequestASnapshot()
    {
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var approval = new ProjectApproval(Revision);
        sessions.Setup(x => x.InspectProjectDraftAsync("owner", "session", default))
            .ReturnsAsync(Service.OfflineDraft(Original(), null));
        sessions.Setup(x => x.ProjectDraftAsync("owner", "session", approval, default))
            .ThrowsAsync(Service.DraftAccessFailure(503)!);
        var user = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "owner")], "test"));
        var controller = new InfraAgentSessionsController(sessions.Object)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext { User = user } },
        };
        Assert.IsType<OkObjectResult>(await controller.GetProjectDraft("session", default));
        var result = await controller.ApproveProjectDraft("session", approval, default);
        Assert.Equal(503, Assert.IsType<ObjectResult>(result).StatusCode);
        Assert.IsType<BadRequestObjectResult>(await controller.ApproveProjectDraft("session", null!, default));
        sessions.Verify(x => x.InspectProjectDraftAsync("owner", "session", default), Times.Once);
        sessions.Verify(x => x.ProjectDraftAsync("owner", "session", approval, default), Times.Once);
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public void OnlyAvailabilityErrorsPermitTheReadOnlyPath()
    {
        foreach (var status in new[] { 502, 503, 504 })
        {
            var error = Service.DraftAccessFailure(status)!;
            Assert.Equal("project_workspace_unavailable", error.ErrorCode);
            Assert.Equal(status, error.UpstreamStatus);
        }
        foreach (var status in new[] { 401, 403, 429 })
        {
            var error = Service.DraftAccessFailure(status)!;
            Assert.Equal(status == 429 ? 429 : 403, error.HttpStatus);
            Assert.NotEqual("project_workspace_unavailable", error.ErrorCode);
        }
        foreach (var status in new[] { 200, 400, 404, 409, 422, 500 })
            Assert.Null(Service.DraftAccessFailure(status));
    }

    [Theory]
    [InlineData(InfraAgentSessionStatuses.Idle)]
    [InlineData(InfraAgentSessionStatuses.Failed)]
    public void OfflineViewContainsOnlyTheReviewedPageAndCannotBeUsedForFilmOrApproval(string status)
    {
        var s = Original();
        s.Status = status;
        var view = Service.OfflineDraft(s, Worker + "/healthz");
        Assert.True(view.WorkspaceUnavailable);
        Assert.Equal(Worker + "/healthz", view.WakeUrl);
        Assert.Equal(Commit, view.Commit);
        Assert.Equal(s.ProjectApprovedPages![0], Assert.Single(view.ApprovedPages!));
        Assert.Empty(view.Revision);
        Assert.Empty(view.Files);
        Assert.Null(view.Executors);
        Assert.Null(view.PreviewUrl);
        Assert.False(view.CanRecycle || view.CanSyncBase || view.VolumeMounted);
        var page = new QuickCreationProject(s.Id, Revision, "public/lesson.html", Commit);
        Assert.Null(DesignArtifactsController.ResolveQuickProject(page, view with { Revision = Revision }));
    }

    [Fact]
    public void InvalidOrAmbiguousSnapshotsNeverReturnAPage()
    {
        Action<InfraAgentSession>[] change =
        [
            s => s.ProjectCommit = null, s => s.ProjectCommit = "older", s => s.ProjectRevision = "",
            s => s.ProjectPreviewPath = "other.html", s => s.ProjectApprovedPages = [],
            s => s.ProjectApprovedPages = [new("public/lesson.html", new string('a', 262145))],
            s => s.ProjectApprovedPages = [.. s.ProjectApprovedPages!, new("public/other.html", "other")],
        ];
        foreach (var apply in change)
        {
            var s = Original();
            apply(s);
            var view = Service.OfflineDraft(s, null);
            Assert.True(view.WorkspaceUnavailable);
            Assert.Null(view.Commit);
            Assert.Null(view.ApprovedPages);
            Assert.Null(view.WakeUrl);
            Assert.Empty(view.Revision);
        }
    }

    [Fact]
    public void SharedArchivedRunningOrRecoveringSessionsCannotReadASnapshot()
    {
        Action<InfraAgentSession>[] change =
        [
            s => s.ConnectionId = "shared", s => s.ClientApp = "other", s => s.CdsSessionId = null,
            s => s.IsArchived = true, s => s.ManualTakeoverEnabled = true, s => s.ToolPolicy = "other",
            s => s.Status = InfraAgentSessionStatuses.Running, s => s.ActiveMessageId = "wait",
            s => s.CurrentRuntimeRunId = "new", s => s.PendingCdsSessionIds.Add("pending"),
            s => s.ProjectReviewUntil = DateTime.UtcNow.AddMinutes(1), s => s.ProjectRecovery = new(),
            s => s.StartAttemptId = "starting", s => s.CleanupRequestedAt = DateTime.UtcNow,
        ];
        foreach (var apply in change)
        {
            var s = Original();
            apply(s);
            Assert.Throws<InfraAgentSessionException>(() => Service.OfflineDraft(s, null));
        }
    }

    private static JsonObject SleepingPool() => new()
    {
        ["projectId"] = "one", ["id"] = "pool", ["branch"] = "cds-managed-runtime",
        ["githubCommitSha"] = "cds-managed-runtime", ["status"] = "idle",
        ["previewRuntime"] = "sleeping", ["lastStopSource"] = "scheduler",
        // CDS 保留上次部署的运行结果，本轮是否休眠由 previewRuntime 判定。
        ["previewDeployment"] = new JsonObject { ["status"] = "running" },
        ["services"] = new JsonObject { ["worker"] = new JsonObject
        {
            ["profileId"] = "worker", ["status"] = "stopped", ["containerId"] = new string('f', 64),
        } },
        ["previewUrl"] = Worker,
        ["previewEntries"] = new JsonArray(new JsonObject { ["primary"] = true, ["url"] = Worker }),
    };

    private static string? Link(JsonObject pool, string origin = Worker) =>
        Service.SleepingProjectPreview(new JsonObject { ["branches"] = new JsonArray(pool) }.ToJsonString(),
            "one", "pool", "worker", new Uri(origin));

    [Fact]
    public void OnlyAnUnambiguousPublicEntryOfThisSleepingPoolIsOffered()
    {
        Assert.Equal(Worker + "/healthz", Link(SleepingPool()));
        var prior = SleepingPool();
        prior.Remove("previewDeployment");
        prior["previewEntries"]![0]!["serviceId"] = "worker";
        Assert.Equal(Worker + "/healthz", Link(prior));
        Action<JsonObject>[] change =
        [
            b => b["projectId"] = "other", b => b["id"] = "other", b => b["status"] = "running",
            b => b["branch"] = "main", b => b["lastStopSource"] = "manual", b => b["paused"] = true,
            b => b["archive"] = new JsonObject(), b => b["executorId"] = "other",
            b => b["previewRuntime"] = "paused", b => b["previewRuntime"] = null,
            b => b["services"]!["second"] = new JsonObject(), b => b["services"]!["worker"]!["status"] = "running",
            b => b["services"]!["worker"]!["pendingRuntime"] = new JsonObject(),
            b => b["services"]!["worker"]!["retainedRuntimes"] = new JsonArray(new JsonObject()),
            b => b["services"]!["worker"]!["containerId"] = "lost",
            b => b["previewDeployment"]!["status"] = "starting", b => b["previewUrl"] = Worker + "?key=value",
            b => b["previewEntries"]![0]!["url"] = "https://other.example.org",
            b => b["previewEntries"]![0]!["primary"] = false, b => b["previewEntries"]![0]!["hidden"] = true,
            b => b["previewEntries"]![0]!["serviceId"] = "other", b => b["previewEntries"]!.AsArray().Add(new JsonObject()),
        ];
        foreach (var apply in change)
        {
            var pool = SleepingPool();
            apply(pool);
            Assert.Null(Link(pool));
        }
    }

    [Theory]
    [InlineData("http://worker.example.org")]
    [InlineData("https://x@worker.example.org")]
    [InlineData("https://worker.example.org:8585")]
    [InlineData("https://worker.example.org/other")]
    [InlineData("https://worker.example.org/#next")]
    [InlineData("https://127.0.0.1")]
    public void TheConfiguredOriginItselfMustBeSuitableForNavigation(string origin)
    {
        var pool = SleepingPool();
        pool["previewUrl"] = origin;
        pool["previewEntries"]![0]!["url"] = origin;
        Assert.Null(Link(pool, origin));
    }
}
