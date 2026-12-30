using System.Diagnostics;
using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.AssetStorage;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public partial class VideoSceneConcurrencyTests
{
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ImportBusy_RejectsBeforeBufferingBodyAndReleasesSlotAfterFailure()
    {
        await using var test = await VideoSceneTestDatabase.CreateAsync();
        var controller = ImportController(test, test.OwnerId);
        controller.Request.ContentType = "multipart/form-data; boundary=never-read";
        var body = new Mock<Stream>();
        body.SetupGet(stream => stream.CanRead).Returns(true);
        body.Setup(stream => stream.ReadAsync(It.IsAny<Memory<byte>>(), It.IsAny<CancellationToken>()))
            .Throws(new InvalidOperationException("请求体不应读取"));
        controller.Request.Body = body.Object;
        await VideoAgentController.ImportMediaSlots.WaitAsync();
        try
        {
            var busy = await controller.ImportScenes("project");
            ((ObjectResult)busy).StatusCode.ShouldBe(429);
            body.Verify(stream => stream.ReadAsync(It.IsAny<Memory<byte>>(), It.IsAny<CancellationToken>()), Times.Never);
        }
        finally { VideoAgentController.ImportMediaSlots.Release(); }
        controller.Request.Form = new FormCollection(new Dictionary<string, Microsoft.Extensions.Primitives.StringValues>());
        (await controller.ImportScenes("project")).ShouldBeOfType<BadRequestObjectResult>();
        VideoAgentController.ImportMediaSlots.CurrentCount.ShouldBe(1);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ReorderImportedClips_PreservesPreciseDurationAndTrims(bool trimmed)
    {
        await using var test = await VideoSceneTestDatabase.CreateAsync();
        var run = NewRun("reorder-fractional", test.OwnerId, SceneItemStatus.Done, SceneItemStatus.Done, SceneItemStatus.Done);
        var durations = new[] { 2.4, 5.2, 3.4 };
        var project = new VideoProject { OwnerAdminId = test.OwnerId, AppKey = run.AppKey, LatestRunId = run.Id };
        var clips = durations.Select((duration, index) => new VideoTimelineClip {
            Id = $"clip-{index}", SceneIndex = index, DurationSeconds = duration,
            AssetUrl = $"https://fixture.invalid/scene-{index}.mp4",
            TrimStartSeconds = trimmed && index == 0 ? 0.1 : 0,
            TrimEndSeconds = trimmed && index == 0 ? 0.2 : 0,
            Transition = index == 0 ? "fade" : null,
        }).ToList();
        for (var index = 0; index < run.Scenes.Count; index++)
        {
            run.Scenes[index].Duration = (int)Math.Ceiling(durations[index]);
            run.Scenes[index].VideoUrl = clips[index].AssetUrl;
        }
        project.TimelineTracks = [new VideoTimelineTrack { Clips = clips }];
        run.ProjectId = project.Id;
        await test.Context.VideoProjects.InsertOneAsync(project);
        await test.SaveRunAsync(run);

        await test.CreateService().ReorderScenesAsync(run.Id, test.OwnerId, [1, 0, 2], run.AppKey);

        var saved = await test.Context.VideoProjects.Find(item => item.Id == project.Id).SingleAsync();
        var actual = saved.TimelineTracks.Single().Clips;
        Assert.Equal(new[] { 5.2, 2.4, 3.4 }, actual.Select(clip => clip.DurationSeconds));
        Assert.Equal(new[] { 0, 1, 2 }, actual.Select(clip => clip.SceneIndex!.Value));
        Assert.Equal("clip-0", actual[1].Id);
        Assert.Equal("fade", actual[1].Transition);
        Assert.Equal(trimmed ? 0.1 : 0, actual[1].TrimStartSeconds);
        Assert.Equal(trimmed ? 0.2 : 0, actual[1].TrimEndSeconds);
        Assert.Equal(5.2, actual[1].StartSeconds, 6);
        Assert.Equal(trimmed ? 7.3 : 7.6, actual[2].StartSeconds, 6);
        Assert.Empty(test.VideoClient.Invocations);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB"), Trait("CIService", "FFmpeg")]
    [Fact]
    public async Task ImportClips_ShouldPersistNewEditableRunAndKeepPreviousRunWithoutAnySupplierCalls()
    {
        await using var test = await VideoSceneTestDatabase.CreateAsync();
        var project = await test.CreateService().CreateProjectAsync("video-agent", test.OwnerId,
            new CreateVideoProjectRequest { Title = "三镜已有素材" });
        var previous = NewRun("previous-import-project", test.OwnerId, SceneItemStatus.Done);
        previous.ProjectId = project.Id;
        await test.SaveRunAsync(previous);
        await test.Context.VideoProjects.UpdateOneAsync(item => item.Id == project.Id,
            Builders<VideoProject>.Update.Set(item => item.LatestRunId, previous.Id).Set(item => item.Status, VideoProjectStatus.Editing));
        test.AssetStorage.Setup(storage => storage.SaveAsync(It.IsAny<byte[]>(), "video/mp4", It.IsAny<CancellationToken>(),
                AppDomainPaths.DomainVideoAgent, AppDomainPaths.TypeVideo, null, ".mp4"))
            .ReturnsAsync((byte[] bytes, string mime, CancellationToken _, string? domain, string? type, string? fileName, string? extension) =>
            {
                var sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
                return new StoredAsset(sha, $"https://fixture.invalid/{sha}.mp4", bytes.Length, mime);
            });
        var controller = ImportController(test, test.OwnerId);
        var directory = Path.Combine(Path.GetTempPath(), $"import-controller-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(directory);
        try
        {
            var source = Path.Combine(directory, "scene.mp4");
            var info = new ProcessStartInfo("ffmpeg") { UseShellExecute = false, RedirectStandardError = true };
            foreach (var value in new[] { "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=160x90:r=25", "-t", "0.6", "-c:v", "libx264", "-threads", "1", source }) info.ArgumentList.Add(value);
            using (var process = Process.Start(info)!)
            {
                var error = process.StandardError.ReadToEndAsync();
                await process.WaitForExitAsync();
                process.ExitCode.ShouldBe(0, await error);
            }
            var bytes = await File.ReadAllBytesAsync(source);
            using var first = new MemoryStream(bytes);
            using var second = new MemoryStream(bytes);
            using var third = new MemoryStream(bytes);
            var result = await controller.ImportScenesCoreAsync(project.Id,
                [new FormFile(first, 0, bytes.Length, "files", "第一镜.mp4"), new FormFile(second, 0, bytes.Length, "files", "第二镜.mp4"), new FormFile(third, 0, bytes.Length, "files", "第三镜.mp4")]);
            result.ShouldBeOfType<OkObjectResult>();
            var saved = await test.Context.VideoProjects.Find(item => item.Id == project.Id).SingleAsync();
            saved.LatestRunId.ShouldNotBe(previous.Id);
            var imported = await test.Context.VideoGenRuns.Find(item => item.Id == saved.LatestRunId).SingleAsync();
            imported.Scenes.Count.ShouldBe(3);
            imported.Status.ShouldBe(VideoGenRunStatus.Editing);
            imported.DeploymentSlug.ShouldBe("import-test-branch");
            imported.TaskPermitId.ShouldBeNull();
            imported.Scenes.ShouldAllBe(scene => scene.VideoUrl != null && scene.JobId == null);
            saved.TimelineTracks.Single(track => track.Type == VideoTrackType.Video).Clips.Sum(clip => clip.DurationSeconds)
                .ShouldBe(imported.TotalDurationSeconds, 0.000001);
            (await test.Context.VideoGenRuns.Find(item => item.Id == previous.Id).SingleAsync()).Status.ShouldBe(previous.Status);
            test.VideoClient.Verify(client => client.SubmitAsync(It.IsAny<OpenRouterVideoSubmitRequest>(), It.IsAny<CancellationToken>()), Times.Never);
        }
        finally { Directory.Delete(directory, recursive: true); }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("foreign-owner", 404)]
    [InlineData("foreign-app", 404)]
    [InlineData("active-scene-stale-project", 409)]
    [InlineData("active-export-stale-project", 409)]
    public async Task ImportClips_ShouldRejectForeignOrActuallyActiveProjectBeforeReadingMedia(string variant, int expectedStatus)
    {
        await using var test = await VideoSceneTestDatabase.CreateAsync();
        var project = new VideoProject { OwnerAdminId = test.OwnerId, Status = VideoProjectStatus.Editing,
            AppKey = variant == "foreign-app" ? "visual-agent" : "video-agent" };
        await test.Context.VideoProjects.InsertOneAsync(project);
        if (variant == "active-scene-stale-project")
        {
            var active = NewRun("import-active-scene", test.OwnerId, SceneItemStatus.Submitting);
            active.ProjectId = project.Id;
            active.Status = VideoGenRunStatus.Editing;
            await test.SaveRunAsync(active);
        }
        if (variant == "active-export-stale-project")
            await test.Context.VideoExportTasks.InsertOneAsync(new VideoExportTask { ProjectId = project.Id,
                OwnerAdminId = test.OwnerId, Status = VideoExportTaskStatus.Processing });
        using var stream = new MemoryStream(new byte[12]);
        var result = await ImportController(test, variant == "foreign-owner" ? "different-owner" : test.OwnerId)
            .ImportScenesCoreAsync(project.Id, [new FormFile(stream, 0, stream.Length, "files", "unread.mp4")]);
        ((ObjectResult)result).StatusCode.ShouldBe(expectedStatus);
        test.AssetStorage.Verify(storage => storage.SaveAsync(It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<CancellationToken>(),
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<string?>()), Times.Never);
    }

    private static VideoAgentController ImportController(VideoSceneTestDatabase test, string owner)
    {
        var controller = new VideoAgentController(test.CreateService(), test.Events, test.Context, Mock.Of<IModelPoolQueryService>(),
            test.VideoClient.Object, test.AssetStorage.Object, Mock.Of<IHttpClientFactory>(), new EphemeralDataProtectionProvider(),
            NullLogger<VideoAgentController>.Instance) { ExportDeploymentScope = "import-test-branch" };
        controller.ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext {
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", owner)], "import-test")) } };
        return controller;
    }
}
