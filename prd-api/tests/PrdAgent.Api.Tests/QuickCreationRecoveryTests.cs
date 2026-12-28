using PrdAgent.Core.Models;
using Xunit;
using SiteText = PrdAgent.Api.Services.QuickCreationSiteText;
using Quick = PrdAgent.Api.Controllers.Api.DesignArtifactsController;

namespace PrdAgent.Api.Tests;

public sealed class QuickCreationRecoveryTests
{
    [Fact]
    public void PausedOrFailedFilmCanOpenItsDeliveredRetryAcrossVersionsEvenAfterTheCheckpointExpires()
    {
        var parent = new DesignArtifactRun
        {
            Id = "original", UserId = "owner", ArtifactType = DesignArtifactTypes.CodeFilm,
            Status = RunStatuses.Cancelled, CancelRequestedAt = DateTime.UtcNow, CancelRequestedByUserId = "owner",
            DeploymentSlug = "project::preview::revision::first",
            QuickCreation = new() { BrowserFilm = true, BriefId = "brief" },
        };
        DesignArtifactRun Child() => new()
        {
            Id = "film", UserId = "owner", ArtifactType = DesignArtifactTypes.CodeFilm,
            Status = RunStatuses.Done, RetryOfRunId = parent.Id, ResumeFilmFromRunId = parent.Id,
            DeploymentSlug = "project::preview::revision::second",
            QuickCreation = new() { BrowserFilm = true, BriefId = "brief" },
            QuickCreationMedia = new() { BundleBytes = 100 },
        };
        var completed = Child();
        Assert.Same(completed, Quick.CompletedFilmRetry(parent, [completed]));
        foreach (var change in new Action<DesignArtifactRun>[]
        {
            row => row.UserId = "other", row => row.RetryOfRunId = "other", row => row.Id = parent.Id,
            row => row.ResumeFilmFromRunId = "other", row => row.QuickCreation!.BriefId = "other",
            row => row.QuickCreation!.Trial = true, row => row.QuickCreation!.BrowserFilm = false,
            row => row.QuickCreation!.Revision = new("film", 1, "id", 1, 3, "修改"),
            row => row.Status = RunStatuses.Running, row => row.Status = RunStatuses.Error,
            row => row.QuickCreationMedia = null, row => row.QuickCreationMedia!.BundleBytes = 0,
            row => row.ArtifactType = DesignArtifactTypes.WebPage,
        })
        {
            var other = Child();
            change(other);
            Assert.Null(Quick.CompletedFilmRetry(parent, [other]));
            Assert.Same(completed, Quick.CompletedFilmRetry(parent, [other, completed]));
        }
        parent.CancelRequestedByUserId = "other";
        Assert.Null(Quick.CompletedFilmRetry(parent, [completed]));
        parent.Status = RunStatuses.Error;
        completed.ResumeFilmFromRunId = null;
        parent.QuickCreation.Trial = completed.QuickCreation!.Trial = true;
        Assert.Same(completed, Quick.CompletedFilmRetry(parent, [completed]));
        parent.Status = RunStatuses.Done;
        Assert.Null(Quick.CompletedFilmRetry(parent, [completed]));
    }

    [Fact]
    public async Task FilmTimeIncludesQueueAndPauseWithoutChangingTheLastAttempt()
    {
        var at = DateTime.UtcNow;
        var run = new DesignArtifactRun
        {
            Id = "film", CreatedAt = at.AddSeconds(520), ExecutionStartedAt = at.AddSeconds(521),
            CompletedAt = at.AddSeconds(686.603), Status = RunStatuses.Done,
            QuickCreation = new() { BrowserFilm = true },
        };
        Assert.Equal(167, await Quick.SubmissionToFilmSecondsAsync(run, (_, _) => throw new Exception("No parent"), default));
        run.RetryOfRunId = run.ResumeFilmFromRunId = "paused";
        var parent = new Quick.FilmAttempt(at, null, null, false, RunStatuses.Cancelled);
        Assert.Equal(687, await Quick.SubmissionToFilmSecondsAsync(run, (id, _) =>
            Task.FromResult(id == "paused" ? parent : null), default));
        Assert.Equal(at.AddSeconds(521), run.ExecutionStartedAt);
    }

    [Fact]
    public async Task FilmTimeFollowsTheApprovedTrialAndRequeueButNeverUsesAPartialHistory()
    {
        var at = DateTime.UtcNow;
        var run = new DesignArtifactRun
        {
            Id = "completed", CreatedAt = at.AddMinutes(80), CompletedAt = at.AddMinutes(88).AddSeconds(18),
            Status = RunStatuses.Done, RetryOfRunId = "failed", QuickCreation = new() { BrowserFilm = true },
        };
        var prior = new Quick.FilmAttempt(at.AddMinutes(13), "trial", "trial", false, RunStatuses.Error);
        var parents = new Dictionary<string, Quick.FilmAttempt> { ["failed"] = prior,
            ["trial"] = new(at, null, null, true, RunStatuses.Done) };
        Task<int?> Elapsed() => Quick.SubmissionToFilmSecondsAsync(run, (key, _) =>
            Task.FromResult(parents.GetValueOrDefault(key)), default);
        Assert.Equal(5298, await Elapsed());
        foreach (var invalid in new[]
        {
            prior with { RetryOfRunId = "missing", ResumeFilmFromRunId = null },
            prior with { RetryOfRunId = "completed", ResumeFilmFromRunId = null },
            prior with { Status = RunStatuses.Done }, prior with { ResumeFilmFromRunId = null },
            prior with { CreatedAt = run.CreatedAt.AddSeconds(1) }, prior with { ResumeFilmFromRunId = "other" },
        })
        {
            parents["failed"] = invalid;
            Assert.Null(await Elapsed());
        }
        parents["failed"] = prior;
        run.QuickCreation.Trial = true;
        Assert.Null(await Elapsed());
        run.QuickCreation.Trial = false;
        run.QuickCreation.Revision = new("other-film", 2, "request", 1, 3, "改标题");
        Assert.Null(await Elapsed());
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(2)]
    [InlineData(3)]
    [InlineData(65537)]
    public void ProtectedFilmSnapshotPreservesPreviousJsonEncoding(int size)
    {
        var encrypted = new byte[size];
        new Random(42).NextBytes(encrypted);
        var json = PrdAgent.Api.Services.QuickCreationFilmCheckpointStorage.EncodeProtectedSnapshot(encrypted);
        Assert.Equal(System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(encrypted), json);
        Assert.Equal(encrypted, System.Text.Json.JsonSerializer.Deserialize<byte[]>(json));
    }

    private static string Package(string page) =>
        "<!doctype html><body><div>HTML Loading bundle... unpacking assets</div>" +
        "<script type='__bundler/manifest'>{}</script><script type='__bundler/template'>" +
        System.Text.Json.JsonSerializer.Serialize(page) + "</script><script>ignored()</script></body>";

    [Fact]
    public void HostedBundleUsesInnerVisibleBodyInsteadOfLoader()
    {
        var html = Package("<html><head><title>包装标题</title></head><body><h1>沿河骑行</h1>" +
            "<p>第一站 &amp; 第二站</p><span hidden>隐藏说明</span><script>secret()</script></body></html>");
        var text = SiteText.Extract(html);
        Assert.Contains("沿河骑行", text);
        Assert.Contains("第一站 & 第二站", text);
        foreach (var leaked in new[] { "Loading", "包装标题", "隐藏说明", "secret", "ignored" })
            Assert.DoesNotContain(leaked, text);
        const string plain = "<main><p>短文</p><script>const unused = '__bundler/template'</script></main>";
        Assert.Equal(HostedSiteRevisionRules.ExtractVisibleText(plain), SiteText.Extract(plain));
    }

    [Fact]
    public void BrokenOrAmbiguousPackageCannotQueueTheLoader()
    {
        var valid = Package("<p>一小段内容</p>");
        foreach (var html in new[] { Package("<body><script>nothing()</script></body>"), valid + valid,
                     valid.Replace("__bundler/template", "invalid"), Package(Package("<p>第二层</p>")),
                     "<div>Loading</div><script type='__bundler/template'>{broken</script>" })
        {
            var error = Assert.Throws<InvalidOperationException>(() => SiteText.Extract(html));
            Assert.Contains("上传原稿", error.Message);
            Assert.DoesNotContain("broken", error.Message);
        }
    }

    [Fact]
    public void RequeueOnlyRepairsTheSameUnmodifiedOwnerSource()
    {
        var html = Package("<article>只取这一页正文</article>");
        var site = new HostedSite { Id = "one", OwnerUserId = "owner" };
        var entry = new PrdAgent.Core.Interfaces.HostedSiteEditableEntry(site, html, DateTime.UtcNow.AddDays(-1));
        var frozen = HostedSiteRevisionRules.ExtractVisibleText(html);
        var run = new DesignArtifactRun
        {
            UserId = "owner", Status = RunStatuses.Error, RuntimeFailure = new() { Code = "design_output_missing" },
            QuickCreation = new() { Source = new("site", site.Id, "打包网页") },
            UploadedSources = [new() { Content = frozen }],
        };
        Assert.True(SiteText.NeedsRepair(run));
        Assert.Contains("只取这一页正文", SiteText.Repair(run, entry));
        Assert.Equal(frozen, run.UploadedSources.Single().Content);
        Assert.Throws<InvalidOperationException>(() => SiteText.Repair(run, entry with { ContentVersion = run.CreatedAt.AddDays(1) }));
        Assert.Throws<InvalidOperationException>(() => SiteText.Repair(run, entry with { Html = "<p>changed</p>" }));
        site.OwnerUserId = "other";
        Assert.Throws<KeyNotFoundException>(() => SiteText.Repair(run, entry));
        run.UploadedSources[0].Content = "正文很短也可以生成";
        Assert.False(SiteText.NeedsRepair(run));
        run.UploadedSources[0].Content = frozen;
        run.Status = RunStatuses.Cancelled;
        Assert.False(SiteText.NeedsRepair(run));
        run.RuntimeFailure = null;
        run.CancelRequestedAt = DateTime.UtcNow;
        run.CancelRequestedByUserId = "other";
        Assert.False(SiteText.NeedsRepair(run));
        run.CancelRequestedByUserId = run.UserId;
        site.OwnerUserId = run.UserId;
        Assert.True(SiteText.NeedsRepair(run));
        Assert.Contains("只取这一页正文", SiteText.Repair(run, entry));
        run.BrowserFilmCheckpoint = new("saved", "hash", DateTime.UtcNow, 1, 1, null);
        Assert.False(SiteText.NeedsRepair(run));
    }

    [Fact]
    public void QuickProviderDiagnosisIsLimitedToFailedQuickCreationRuns()
    {
        var run = new DesignArtifactRun { Status = RunStatuses.Error, LifecycleFailureCode = "design_output_missing" };
        Assert.False(Quick.NeedsQuickProviderFailure(run));
        run.QuickCreation = new();
        Assert.True(Quick.NeedsQuickProviderFailure(run));
        run.Status = RunStatuses.Done;
        Assert.False(Quick.NeedsQuickProviderFailure(run));
    }

    [Fact]
    public void AnotherActiveRetryCannotAcceptADifferentActionSceneOrNote()
    {
        var id = Guid.NewGuid().ToString("N");
        var child = new DesignArtifactRun { ResumeFilmFromRunId = "parent", RetryFilmSceneIndex = 2,
            QuickCreationNotes = [new(id, "加上站名", DateTime.UtcNow)] };
        var request = new PrdAgent.Api.Controllers.Api.QuickCreationRetryRequest("retry-unit", 2, id, "加上站名");
        Assert.True(Quick.SameQuickRetry(child, "parent", 2, request));
        Assert.False(Quick.SameQuickRetry(child, null, null, request with { Action = "requeue" }));
        Assert.False(Quick.SameQuickRetry(child, "parent", null, request with { Action = "resume" }));
        Assert.False(Quick.SameQuickRetry(child, "parent", 3, request with { UnitIndex = 3 }));
        Assert.False(Quick.SameQuickRetry(child, "parent", 2, request with { Note = "改个标题" }));
        Assert.False(Quick.SameQuickRetry(child, "parent", 2, request with { NoteId = Guid.NewGuid().ToString("N") }));
    }

    [Fact]
    public void PausedSceneRequiresAStartedFilmAndAnOwnerPause()
    {
        var run = new DesignArtifactRun { UserId = "owner", Status = RunStatuses.Cancelled,
            CancelRequestedAt = DateTime.UtcNow, CancelRequestedByUserId = "owner",
            QuickCreation = new() { BrowserFilm = true } };
        Assert.False(Quick.CanReadQuickScene(run));
        run.ExecutionStartedAt = DateTime.UtcNow;
        Assert.True(Quick.CanReadQuickScene(run));
        run.CancelRequestedByUserId = "other";
        Assert.False(Quick.CanReadQuickScene(run));
        run.Status = RunStatuses.Running;
        Assert.True(Quick.CanReadQuickScene(run));
        run.QuickCreation.BrowserFilm = false;
        Assert.False(Quick.CanReadQuickScene(run));
    }

    [Fact]
    public void PauseRequiresBothOwnerRequestAndWorkerAcknowledgement()
    {
        var run = new DesignArtifactRun { UserId = "mine", Status = RunStatuses.Running,
            CancelRequestedAt = DateTime.UtcNow, CancelRequestedByUserId = "mine" };
        Assert.Equal("running", Quick.QuickStatus(run));
        Assert.False(Quick.CanRecoverQuickRun(run));
        run.Status = RunStatuses.Cancelled;
        Assert.Equal("paused", Quick.QuickStatus(run));
        Assert.True(Quick.CanRecoverQuickRun(run));
        run.CancelRequestedByUserId = "somebody-else";
        Assert.Equal("failed", Quick.QuickStatus(run));
        Assert.False(Quick.CanRecoverQuickRun(run));
        run.CancelRequestedByUserId = "mine";
        run.CancelRequestedAt = null;
        Assert.False(Quick.UserPaused(run));
        run.Status = RunStatuses.Error;
        Assert.True(Quick.CanRecoverQuickRun(run));
        run.Status = RunStatuses.Committing;
        Assert.False(Quick.CanRecoverQuickRun(run));
    }

    [Fact]
    public void QueueEstimatesCountDownUntilTheEvidenceRunsOut()
    {
        Assert.Equal(110, Quick.QueueDelay(1, 0, 120, [10]));
        Assert.Equal(75, Quick.QueueDelay(1, 0, 120, [45]));
        Assert.Equal(195, Quick.QueueDelay(1, 1, 120, [45]));
        Assert.Null(Quick.QueueDelay(1, 0, 120, [130]));
        Assert.Null(Quick.QueueDelay(1, 0, null, [12]));
        Assert.Equal(0, Quick.QueueDelay(1, 0, null, []));
        Assert.Equal(0, Quick.QueueDelay(2, 0, 120, [10]));
        Assert.Equal(15, Quick.QueueDelay(2, 0, 120, [10, 105]));
        Assert.Equal(110, Quick.QueueDelay(2, 1, 120, [10, 105]));
        Assert.Equal(120, Quick.QueueDelay(2, 2, 120, [10]));
        Assert.Equal(86400, Quick.QueueDelay(2, long.MaxValue, 900, [12]));
    }

    [Fact]
    public void MissingArtifactAndInvalidArtifactHaveDifferentRecoveryMessages()
    {
        Assert.Equal("生成服务没有交回影片文件。原稿已保存，可重新排队。", Quick.OutputProblem("design_output_missing", true, false));
        Assert.Equal("影片未通过打包校验。已保留进度，可接着制作。", Quick.OutputProblem("design_output_invalid", true, true));
        Assert.Contains("网页", Quick.OutputProblem("design_output_invalid", false, false));
        Assert.Null(Quick.OutputProblem("unknown", true, false));
    }
}
