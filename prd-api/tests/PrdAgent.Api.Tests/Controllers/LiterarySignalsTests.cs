using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Models.Requests;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class LiterarySignalsTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory();
    private string FileName => Path.Combine(_directory.FullName, "literary.jsonl");
    private const string Owner = "private-identity";
    private const string Manuscript = "private-manuscript";
    private const string Generated = "private-model-output";

    private static ClaimsPrincipal Principal(bool probe = false, string user = Owner) =>
        new(new ClaimsIdentity(new[] { new Claim("sub", user), new Claim("authType", probe ? "synthetic-test" : "browser") }, "test"));

    private static ImageMasterWorkspace Work(int version = 3) => new()
    {
        Id = "private-work", OwnerUserId = Owner, ScenarioType = "article-illustration", SuppressAutoSubmit = true,
        ArticleWorkflow = new() { Version = version }, ArticleContent = Manuscript, ArticleContentWithMarkers = Generated
    };

    private LiterarySignals Signals(ImageMasterWorkspace? snapshot = null) =>
        new(_directory.FullName, (_, _) => Task.FromResult(snapshot), NullLogger<LiterarySignals>.Instance);

    private record Event(int v, string taskKey, long at, string flow, string source, string stage, string outcome, string reason);

    private Event[] Read()
    {
        var lines = File.ReadAllLines(FileName);
        Assert.All(lines, line =>
        {
            Assert.DoesNotContain("private-", line);
            Assert.DoesNotContain(LiteraryWorkspaceHash.Sha256Hex(Manuscript), line);
            using var json = JsonDocument.Parse(line);
            Assert.Equal(8, json.RootElement.EnumerateObject().Count());
        });
        var events = lines.Select(line => JsonSerializer.Deserialize<Event>(line)!).ToArray();
        Assert.All(events, e =>
        {
            Assert.Equal(1, e.v);
            Assert.Matches("^[0-9a-f]{32}$", e.taskKey);
            Assert.InRange(e.at, 1_600_000_000_000L, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        });
        return events;
    }

    [Theory]
    [InlineData(3, Manuscript, Generated, "ok", "ok")]
    [InlineData(3, "truncated", Generated, "fail", "content_mismatch")]
    [InlineData(3, Manuscript, null, "fail", "output_mismatch")]
    [InlineData(2, Manuscript, Generated, "fail", "version_mismatch")]
    [InlineData(4, "edited", null, "unknown", "superseded")]
    public async Task CompareOnlySavedVersionAndConsumeFirstAuthorizedRead(
        int version, string article, string? output, string outcome, string reason)
    {
        var user = Principal();
        var ws = Work();
        var actual = Work(version);
        actual.ArticleContent = article;
        actual.ArticleContentWithMarkers = output;
        using var signals = Signals(actual);
        await signals.StartAsync(default);
        Assert.Null(signals.Begin(user, Owner, new ImageMasterWorkspace(), true));
        using (var attempt = signals.Begin(user, Owner, ws, true)!)
        {
            for (int i = 0; i < 3; i++)
            {
                attempt.Observe(new() { Type = "start", Model = "private-model" });
                attempt.Observe(new() { Type = "delta", Content = "private-tokens" });
            }
            attempt.StreamEnded(true, false, false, false);
            attempt.Saved(3, Manuscript, Generated);
        }
        Assert.Null(signals.BeforeRead(Principal(true), Owner, ws.Id));
        Assert.Null(signals.BeforeRead(Principal(false, "member"), "member", ws.Id));
        var expected = signals.BeforeRead(user, Owner, ws.Id);
        Assert.NotNull(expected);
        signals.ReadBack(expected, new ImageMasterWorkspace());
        signals.ReadBack(expected, actual);
        signals.ReadBack(expected, actual);
        Assert.Null(signals.BeforeRead(user, Owner, ws.Id));
        await signals.StopAsync(default);

        var events = Read();
        Assert.Single(events.Select(e => e.taskKey).Distinct());
        Assert.All(events, e => Assert.Equal(("creation", "business"), (e.flow, e.source)));
        Assert.Equal(new[] { "request", "route", "firstToken", "stream", "save" }, events.Take(5).Select(e => e.stage));
        Assert.Equal(new[] { "readback", "verify" }, events.Skip(5).Select(e => e.stage).Order());
        Assert.All(events.Skip(5), e => Assert.Equal((outcome, reason), (e.outcome, e.reason)));
    }

    [Fact]
    public async Task ConcurrentDraftOrRestartCannotInventOrConsumeANewerReadback()
    {
        using var signals = Signals();
        await signals.StartAsync(default);
        var user = Principal(true);
        var ws = Work();
        void Save(int version)
        {
            using var attempt = signals.Begin(user, Owner, ws, false)!;
            attempt.Saved(version, Manuscript);
            attempt.VerifiedDraft(Work(version));
        }
        Save(3);
        var stale = signals.BeforeRead(user, Owner, ws.Id);
        Save(4);
        signals.ReadBack(stale, ws);
        using var restarted = Signals();
        Assert.Null(restarted.BeforeRead(user, Owner, ws.Id));
        signals.ReadBack(signals.BeforeRead(user, Owner, ws.Id), Work(4));
        await signals.StopAsync(default);
        var events = Read();
        Assert.All(events, e => Assert.Equal(("draft", "probe", "ok"), (e.flow, e.source, e.outcome)));
        Assert.Equal(2, events.Select(e => e.taskKey).Distinct().Count());
        Assert.Equal(events[3].taskKey, Assert.Single(events, e => e.stage == "readback").taskKey);
    }

    [Fact]
    public async Task ModelFailureFallbackAndConflictsDoNotInventSuccessfulWrites()
    {
        using var signals = Signals();
        await signals.StartAsync(default);
        LiterarySignals.Attempt Begin() => signals.Begin(Principal(), Owner, Work(), true)!;
        using (var attempt = Begin()) attempt.StreamFailed();
        using (var attempt = Begin())
        {
            attempt.StreamEnded(false, true, false, false);
            attempt.NotSaved(true);
        }
        using (var attempt = Begin())
        {
            attempt.StreamEnded(false, false, false, false);
            attempt.Saved(3, Manuscript, Generated);
        }
        await signals.StopAsync(default);
        var events = Read();
        Assert.Equal(new[] { "model_error", "fallback", "interrupted" }, events.Where(e => e.stage == "stream").Select(e => e.reason));
        Assert.Equal(new[] { "conflict", "ok" }, events.Where(e => e.stage == "save").Select(e => e.reason));
        Assert.Equal("unknown", Assert.Single(events, e => e.stage == "verify").outcome);
        Assert.DoesNotContain(events, e => e.stage is "firstToken" or "route" or "readback");
    }

    [Fact]
    public async Task IdleWriterChecksTheActualJournalWithoutAddingBusinessEvents()
    {
        using var signals = Signals();
        var marker = Path.Combine(_directory.FullName, "literary.publisher.json");
        long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Assert.False(signals.DirectoryHealthy(Now()));
        await signals.StartAsync(default);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!signals.DirectoryHealthy(Now())) await Task.Delay(10, timeout.Token);
        Assert.False(signals.DirectoryHealthy(Now() + 46_000));
        using var pulse = JsonDocument.Parse(File.ReadAllBytes(marker));
        Assert.Equal(3, pulse.RootElement.EnumerateObject().Count());
        Assert.Equal(1, pulse.RootElement.GetProperty("v").GetInt32());
        Assert.True(pulse.RootElement.GetProperty("ok").GetBoolean());
        Assert.InRange(pulse.RootElement.GetProperty("at").GetInt64(), Now() - 10_000, Now());
        Assert.Empty(File.ReadAllBytes(FileName));
        await signals.StopAsync(default);
        Assert.False(signals.DirectoryHealthy(Now()));
    }

    [Fact]
    public async Task FailedWriteMarksTheReaderAndTheHealthProbeEvenIfTheDirectoryIsWritable()
    {
        // The pulse can be replaced, but opening the actual journal for append fails.
        Directory.CreateDirectory(FileName);
        using var signals = Signals();
        await signals.StartAsync(default);
        using (var attempt = signals.Begin(Principal(), Owner, Work(), false)!)
            attempt.NotSaved(false);
        var marker = Path.Combine(_directory.FullName, "literary.publisher.json");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!File.Exists(marker)) await Task.Delay(10, timeout.Token);
        Assert.False(signals.DirectoryHealthy(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        await signals.StopAsync(default);
        using var pulse = JsonDocument.Parse(File.ReadAllBytes(marker));
        Assert.False(pulse.RootElement.GetProperty("ok").GetBoolean());
        Assert.DoesNotContain("private", pulse.RootElement.ToString());
    }

    [Theory]
    [InlineData("")]
    [InlineData(".1")]
    public async Task TornJournalIsIsolatedBeforePublishingAndItsLossSurvivesRestart(string suffix)
    {
        var line = JsonSerializer.Serialize(new LiterarySignals.Signal(1, Guid.NewGuid().ToString("N"),
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), "draft", "business", "request", "ok", "ok"));
        File.WriteAllText(FileName + suffix, line + "\n{\"v\":1,\"taskKey\":\"private-");
        var pulse = Path.Combine(_directory.FullName, "literary.publisher.json");
        for (var n = 0; n < 2; n++)
        {
            if (File.Exists(pulse)) File.Delete(pulse);
            using var signals = Signals();
            await signals.StartAsync(default);
            using (var attempt = signals.Begin(Principal(), Owner, Work(), false)!)
                attempt.NotSaved(false);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (!File.Exists(pulse)) await Task.Delay(10, timeout.Token);
            Assert.False(signals.DirectoryHealthy(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
            await signals.StopAsync(default);
            using var marker = JsonDocument.Parse(File.ReadAllBytes(pulse));
            Assert.False(marker.RootElement.GetProperty("ok").GetBoolean());
            Assert.DoesNotContain("private-", File.ReadAllText(pulse));
            Assert.Equal(line, File.ReadLines(FileName + suffix).First());
            Assert.Equal((suffix == "" ? 1 : 0) + (n + 1) * 2, Read().Length);
        }
    }

    [Fact]
    public void TornJournalKeepsThePrefixAndDoesNotConsumeTheNextCompleteEvent()
    {
        using var signals = Signals();
        signals.Append("{\"v\":1}"u8.ToArray());
        File.AppendAllText(FileName, "{\"v\":");
        signals.Append("{\"v\":2}"u8.ToArray());
        Assert.Equal("{\"v\":1}\n{\"v\":2}\n", File.ReadAllText(FileName));
        File.AppendAllText(FileName, "{\"v\":3}");
        signals.Append("{\"v\":4}"u8.ToArray());
        Assert.Equal("{\"v\":1}\n{\"v\":2}\n{\"v\":3}\n{\"v\":4}\n", File.ReadAllText(FileName));
    }

    [Fact]
    public void TornJournalWithUnwritableLossMarkerPreservesTheEvidenceAndRetriesLater()
    {
        using var signals = Signals();
        File.WriteAllText(FileName, "{}\n{\"v\":");
        var marker = Path.Combine(_directory.FullName, "literary.incomplete");
        Directory.CreateDirectory(marker);
        Assert.ThrowsAny<IOException>(() => signals.Append("{}"u8.ToArray()));
        Assert.Equal("{}\n{\"v\":", File.ReadAllText(FileName));
        Directory.Delete(marker);
        signals.Append("{}"u8.ToArray());
        Assert.Equal("{}\n{}\n", File.ReadAllText(FileName));
        Assert.Equal(new byte[] { 1 }, File.ReadAllBytes(marker));
    }

    [Fact]
    public void DedicatedFileRotatesAndRefusesLinkedOrSharedWriteTargets()
    {
        using var signals = Signals();
        var full = new byte[1024 * 1024];
        full[^1] = (byte)'\n';
        File.WriteAllBytes(FileName, full);
        signals.Append("{}"u8.ToArray());
        Assert.Equal(1024 * 1024, new FileInfo(FileName + ".1").Length);
        Assert.Equal("{}\n", File.ReadAllText(FileName));
        if (OperatingSystem.IsWindows()) return;
        Assert.Equal(UnixFileMode.UserWrite | UnixFileMode.UserRead | UnixFileMode.GroupRead, File.GetUnixFileMode(FileName));
        File.Delete(FileName);
        File.CreateSymbolicLink(FileName, FileName + ".1");
        Assert.Throws<IOException>(() => signals.Append([]));
        File.Delete(FileName);
        File.SetUnixFileMode(_directory.FullName, File.GetUnixFileMode(_directory.FullName) | UnixFileMode.GroupWrite);
        Assert.Throws<IOException>(() => signals.Append([]));
    }

    [Theory, Trait("Category", "Integration")]
    [InlineData("healthy")]
    [InlineData("before-verify")]
    [InlineData("after-verify")]
    public async Task RealWorkspaceSaveGenerateVerifyThenReadArticle(string scenario)
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
            ?? throw new InvalidOperationException("文学创作回读集成测试需要独立 Mongo");
        var dbName = "test_literary_signal_" + Guid.NewGuid().ToString("N");
        var db = new MongoDbContext(connection, dbName);
        try
        {
            var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                { ["MAP_PERCEPTION_DIR"] = _directory.FullName }).Build();
            using var signals = new LiterarySignals(configuration, db, NullLogger<LiterarySignals>.Instance);
            // 延后启动后台队列，稳定复现写入后、独立校验前发生的同版本损坏。
            if (scenario != "before-verify") await signals.StartAsync(default);
            var ws = Work();
            await db.ImageMasterWorkspaces.InsertOneAsync(ws);
            var article = new string('字', 64000) + Manuscript;
            var draft = new LiteraryAgentWorkspaceController(db, null!, NullLogger<LiteraryAgentWorkspaceController>.Instance, signals)
                { ControllerContext = new() { HttpContext = new DefaultHttpContext { User = Principal(true) } } };
            Assert.IsType<OkObjectResult>(await draft.UpdateWorkspace(ws.Id, new() { ArticleContent = article }, default));
            Assert.IsType<OkObjectResult>(await draft.GetWorkspaceDetail(ws.Id));

            // 真实的两个控制器、版本条件写入与后台投影查询。模型由进程内流替代，不发起计费请求。
            static async IAsyncEnumerable<LLMStreamChunk> Chunks()
            {
                yield return new() { Type = "start", Model = "private-model" };
                await Task.Yield();
                yield return new() { Type = "delta", Content = Generated };
                yield return new() { Type = "done" };
            }
            var client = new Mock<ILLMClient>();
            client.Setup(c => c.StreamGenerateAsync(It.IsAny<string>(), It.IsAny<List<LLMMessage>>(), false, It.IsAny<CancellationToken>()))
                .Returns(Chunks());
            var gateway = new Mock<ILlmGateway>();
            gateway.SetReturnsDefault(client.Object);
            var creation = new ImageMasterController(db, null!, null!, null!, NullLogger<ImageMasterController>.Instance, null!,
                gateway.Object, Mock.Of<ILLMRequestContextAccessor>(), null!, null!, signals)
                { ControllerContext = new() { HttpContext = new DefaultHttpContext { User = Principal(true) } } };
            creation.Response.Body = new MemoryStream();
            await creation.GenerateArticleMarkers(ws.Id, new GenerateArticleMarkersRequest(article, "test", null, "legacy", null, null), default);
            var saved = await db.ImageMasterWorkspaces.Find(w => w.Id == ws.Id).SingleAsync();
            Assert.Equal(Generated, saved.ArticleContentWithMarkers);
            Assert.Equal(article, saved.ArticleContent);
            Task Truncate() => db.ImageMasterWorkspaces.UpdateOneAsync(w => w.Id == ws.Id,
                Builders<ImageMasterWorkspace>.Update.Set(w => w.ArticleContent, article[..100]));
            if (scenario == "before-verify")
            {
                await Truncate();
                await signals.StartAsync(default);
            }
            for (int i = 0; i < 200 && (!File.Exists(FileName) || File.ReadLines(FileName).Count() < 10); i++) await Task.Delay(25);
            var verification = Assert.Single(Read(), e => e.flow == "creation" && e.stage == "verify");
            Assert.Equal(scenario == "before-verify" ? "content_mismatch" : "ok", verification.reason);
            if (scenario == "after-verify") await Truncate();
            draft.HttpContext.User = Principal(true, "other");
            Assert.Equal(403, Assert.IsType<ObjectResult>(await draft.GetWorkspaceDetail(ws.Id)).StatusCode);
            draft.HttpContext.User = Principal(true);
            Assert.IsType<OkObjectResult>(await draft.GetWorkspaceDetail(ws.Id));
            await signals.StopAsync(default);

            var events = Read();
            Assert.All(events, e => Assert.Equal("probe", e.source));
            Assert.Equal(2, events.Select(e => e.taskKey).Distinct().Count());
            Assert.Equal(new[] { "request", "save", "verify", "readback" }, events.Where(e => e.flow == "draft").Select(e => e.stage));
            Assert.Equal(new[] { "request", "route", "firstToken", "stream", "save", "verify", "readback" },
                events.Where(e => e.flow == "creation").Select(e => e.stage));
            Assert.All(events.Take(9), e => Assert.Equal("ok", e.outcome));
            Assert.Equal(scenario == "healthy" ? ("ok", "ok") : ("fail", "content_mismatch"),
                (events[^1].outcome, events[^1].reason));
        }
        finally { await new MongoClient(connection).DropDatabaseAsync(dbName); }
    }

    public void Dispose() => _directory.Delete(true);
}
