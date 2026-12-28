using System.Text.Json;
using System.Net;
using System.Net.Http.Json;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Xunit;
using Service = PrdAgent.Infrastructure.Services.InfraAgentSessions.InfraAgentSessionService;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentNativeProjectTests
{
    [Theory]
    [InlineData(404, "{\"error\":{\"code\":\"session_not_found\"}}", true)]
    [InlineData(404, "{\"error\":{\"code\":\"project_not_found\"}}", null)]
    [InlineData(404, "<html>session_not_found</html>", null)]
    [InlineData(403, "{\"error\":{\"code\":\"session_not_found\"}}", null)]
    [InlineData(503, "{\"error\":{\"code\":\"session_not_found\"}}", null)]
    [InlineData(200, "{}", null)]
    [InlineData(200, "{\"item\":{\"id\":\"old\",\"projectId\":\"other\",\"status\":\"idle\"}}", null)]
    [InlineData(200, "{\"item\":{\"id\":\"old\",\"projectId\":\"pool\",\"clientUser\":\"owner\",\"clientApp\":\"map-cloud-app\",\"gitRepository\":\"org/repo\",\"gitRef\":\"codex/dev\",\"status\":\"running\"}}", false)]
    public void NativeReadOnlyAcceptsOriginalIdentityOrExplicitMissing(int status, string body, bool? expected)
    {
        var session = new InfraAgentSession { UserId = "owner", CdsProjectId = "pool", CdsSessionId = "old",
            ClientApp = "map-cloud-app", GitRepository = "org/repo", GitRef = "codex/dev" };
        if (expected == null) Assert.Throws<InfraAgentSessionException>(() => Service.NativeSessionMissing(session, status, body));
        else Assert.Equal(expected.Value, Service.NativeSessionMissing(session, status, body));
    }

    private static (IConfiguration, InfraAgentSession, Mock<IInfraConnectionService>) ProjectFixture()
    {
        const string prefix = "InfraConnections:CodeProjects:map:";
        var cfg = new ConfigurationBuilder().AddInMemoryCollection().Build();
        cfg[prefix + "DeveloperUserId"] = "owner";
        cfg[prefix + "CodeProjectId"] = "map";
        cfg[prefix + "Name"] = "Dedicated";
        cfg[prefix + "ProjectId"] = "pool";
        cfg[prefix + "Origin"] = "https://cds.example.org";
        cfg[prefix + "WorkerUrl"] = "https://worker.example.org";
        cfg[prefix + "PreviewUrl"] = "https://preview.example.org";
        cfg[prefix + "GitRepository"] = "org/repo";
        cfg[prefix + "GitRef"] = "codex/dev";
        cfg[prefix + "RuntimeProfileId"] = "code";
        cfg[prefix + "CodexModel"] = "gpt-test";
        cfg[prefix + "GatewayOrigin"] = "https://gw.example.org";
        cfg[prefix + "GatewayCaller"] = AppCallerRegistry.InfraAgent.NativeProject.Chat;
        var connection = new InfraConnection { Id = ProjectScope.ForUser(cfg, "owner").Single().Id, CreatedByUserId = "owner",
            ProjectId = "pool", PartnerBaseUrl = "https://cds.example.org" };
        var session = new InfraAgentSession { Id = "same", UserId = "owner", ConnectionId = connection.Id,
            CdsProjectId = "pool", CdsSessionId = "old", GitRepository = "org/repo", GitRef = "codex/dev",
            RuntimeProfileId = "code", Model = "claude-sonnet-4-6", ClientApp = "map-cloud-app",
            ToolPolicy = InfraAgentToolPolicies.CodeWritableConfirm, StartedAt = DateTime.UtcNow.AddHours(-1) };
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(x => x.FindCodeProjectAsync(connection.Id, "owner", It.IsAny<CancellationToken>())).ReturnsAsync(connection);
        connections.Setup(x => x.ReadProjectToken(connection, false)).Returns("test-token");
        connections.Setup(x => x.ReadProjectToken(connection, true)).Returns(new string('w', 40));
        return (cfg, session, connections);
    }

    [Fact]
    public async Task FirstTurnAndRetryBeforeCheckoutDoNotRequireAnExistingWorkspace()
    {
        var (_, session, _) = ProjectFixture();
        session.ActiveMessageId = "first";
        session.LastTurnStartedAt = DateTime.UtcNow;
        await Service.CheckContinuedProjectAsync(session, () => throw new InvalidOperationException());
        session.NeedsResumeContext = true;
        session.CdsSessionId = "reconnected";
        session.LastCompletedMessageId = " ";
        await Service.CheckContinuedProjectAsync(session, () => throw new InvalidOperationException());
    }

    [Theory]
    [InlineData("previous", null)]
    [InlineData(null, "previous-commit")]
    public async Task ContinuedProjectRequiresOriginalWorkspaceEvenAfterRemoteSessionChanges(string? completed, string? commit)
    {
        var (_, session, _) = ProjectFixture();
        session.CdsSessionId = "reconnected";
        session.ActiveMessageId = "next";
        session.LastCompletedMessageId = completed;
        session.ProjectCommit = commit;
        var reads = 0;
        await Service.CheckContinuedProjectAsync(session, () => Task.FromResult(++reads == 1));
        Assert.Equal(1, reads);
        var unmounted = await Assert.ThrowsAsync<InfraAgentSessionException>(() =>
            Service.CheckContinuedProjectAsync(session, () => Task.FromResult(false)));
        Assert.Equal("project_draft_conflict", unmounted.ErrorCode);
        // 空卷读取草稿会在确认挂载前失败，此时禁止继续执行本轮。
        var missing = new InfraAgentSessionException("project_draft_conflict", "未找到原工作区", 409);
        Assert.Same(missing, await Assert.ThrowsAsync<InfraAgentSessionException>(() =>
            Service.CheckContinuedProjectAsync(session, () => Task.FromException<bool>(missing))));
    }

    [Fact]
    public async Task ControlledRecycleAndUnrelatedSessionsDoNotUseTheOrdinaryDraftProbe()
    {
        var (_, session, _) = ProjectFixture();
        session.LastCompletedMessageId = "previous";
        Task Probe() => Service.CheckContinuedProjectAsync(session, () => throw new InvalidOperationException());
        session.ProjectRecovery = new();
        await Probe();
        session.ProjectRecovery.Current = "bbbbbbbbbbbb";
        await Probe();
        session.ProjectRecovery = null;
        session.ClientApp = "other";
        await Probe();
        session.ClientApp = "map-cloud-app";
        session.ConnectionId = "shared";
        await Probe();
    }

    [Theory]
    [InlineData(null)]
    [InlineData(true)]
    [InlineData(false)]
    [Trait("Category", "Integration")]
    public async Task MissingRemoteRebindsExistingProjectBeforeQueueingOnlyTheNewInput(bool? sameRecoveredDraft)
    {
        var uri = Environment.GetEnvironmentVariable("MAP_NATIVE_PROJECT_TEST_MONGO");
        Assert.False(string.IsNullOrWhiteSpace(uri), "请指定独占 MongoDB");
        var db = new MongoDbContext(uri!, "native_rebind_" + Guid.NewGuid().ToString("N"));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var (cfg, session, connections) = ProjectFixture();
        var profiles = new Mock<IInfraAgentRuntimeProfileService>();
        profiles.Setup(x => x.ResolveAsync("code", "owner", It.IsAny<CancellationToken>())).ReturnsAsync(
            new InfraAgentRuntimeProfileSecretView("code", "Test", "claude-sdk", "anthropic", "https://gw.example.org",
                session.Model!, 1, 512, 90, "restricted", 30, "test-credential"));
        var jobs = new Mock<IInfraAgentRuntimeJobQueue>();
        var grants = new Mock<ITaskScopedRuntimeGrantIssuer>(MockBehavior.Strict);
        grants.Setup(x => x.PrepareAsync(It.IsAny<SidecarRunRequest>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException("test_stop", "测试到发起授权为止", 409));
        using var responder = new NativeReadResponder();
        using var http = new HttpClient(responder);
        var service = new Service(db, NullLogger<Service>.Instance, connections.Object, profiles.Object, null,
            jobs.Object, Mock.Of<IAgentToolRegistry>(), http, configuration: cfg, nativeGrants: grants.Object);
        try
        {
            await db.InfraAgentSessions.InsertOneAsync(session, cancellationToken: ct);
            if (sameRecoveredDraft.HasValue)
            {
                var draft = await service.ProjectDraftAsync("owner", "same", null, ct);
                var recovery = new InfraProjectRecovery { Previous = "aaaaaaaaaaaa", Worker = "aaaaaaaaaaaa",
                    Current = "bbbbbbbbbbbb", Revision = draft!.Revision };
                await db.InfraAgentSessions.UpdateOneAsync(x => x.Id == session.Id,
                    Builders<InfraAgentSession>.Update.Set(x => x.ProjectRecovery, recovery), cancellationToken: ct);
                responder.Changed = !sameRecoveredDraft.Value;
            }
            await db.InfraAgentMessages.InsertOneAsync(new() { SessionId = "same", Content = "prior" }, cancellationToken: ct);
            using var identity = TaskExecutionContext.Enter(new TaskExecutionIdentity("permit"));
            var input = new SendInfraAgentMessageRequest("continue in this draft", "codex");
            await Assert.ThrowsAsync<InfraAgentSessionException>(() => service.SendMessageAsync("owner", "same", input, ct));
            Assert.Empty(jobs.Invocations);
            Assert.Equal("old", (await service.GetAsync("owner", "same", ct))!.CdsSessionId);
            Assert.Equal(1, await db.InfraAgentMessages.CountDocumentsAsync(x => x.SessionId == "same", cancellationToken: ct));
            var restored = await service.SendMessageAsync("owner", "same", input, ct);
            Assert.Equal("new", restored!.CdsSessionId);
            Assert.Equal(3, responder.Requests);
            var job = Assert.IsType<InfraAgentRuntimeJob>(Assert.Single(jobs.Invocations).Arguments[0]);
            Assert.Equal("same", job.SessionId);
            Assert.Equal(input.Content, job.Content);
            Assert.Equal("permit", job.TaskPermitId);
            Assert.Empty(grants.Invocations);
            if (sameRecoveredDraft.HasValue)
            {
                await service.RunRuntimeJobAsync(job.UserId, job.SessionId, job.MessageId, job.Content, ct);
                Assert.Equal(3, responder.Requests);
                Assert.Equal(new[] { "old", "new" }, responder.DraftReads);
                Assert.Equal(sameRecoveredDraft.Value ? 1 : 0, grants.Invocations.Count);
                var checkedSession = await db.InfraAgentSessions.Find(x => x.Id == "same").SingleAsync(ct);
                Assert.Equal(sameRecoveredDraft.Value, checkedSession.ProjectRecovery == null);
            }
        }
        finally { await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName); }
    }

    [Fact]
    public void SyncRequiresAnAvailableDedicatedSessionAndRejectsExtraFields()
    {
        var now = DateTime.UtcNow;
        var (_, session, _) = ProjectFixture();
        Assert.True(Service.CanSyncSession(session, now));
        session.Status = InfraAgentSessionStatuses.Failed;
        Assert.True(Service.CanSyncSession(session, now));
        foreach (Action<InfraAgentSession> block in new Action<InfraAgentSession>[]
        {
            x => x.ConnectionId = "shared", x => x.ActiveMessageId = "busy", x => x.StartAttemptId = "start",
            x => x.Status = "running", x => x.CurrentRuntimeRunId = "run", x => x.CleanupRequestedAt = now,
            x => x.ProjectReviewUntil = now.AddMinutes(1), x => x.ProjectRecovery = new() { Current = "checked" },
            x => x.ProjectRecovery = new(), x => x.ManualTakeoverEnabled = true, x => x.IsArchived = true,
            x => x.StopLeaseExpiresAt = now.AddSeconds(1), x => x.PendingCdsSessionIds.Add("pending")
        })
        {
            var (_, blocked, _) = ProjectFixture();
            block(blocked);
            Assert.False(Service.CanSyncSession(blocked, now));
        }
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ProjectBaseSync>("{}", options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ProjectBaseSync>(
            """{"revision":"previous","commit":"remote","branch":"other"}""", options));
    }

    [Theory]
    [InlineData("completed", null)]
    [InlineData("failed", null)]
    [InlineData("changed", "project_draft_sync_unconfirmed")]
    [InlineData("wrong-base", "project_draft_sync_unconfirmed")]
    [InlineData("running", "project_draft_conflict")]
    [InlineData("busy", "project_draft_conflict")]
    [InlineData("unmounted", "project_draft_conflict")]
    [InlineData("pending-publication", "project_draft_conflict")]
    [InlineData("stale", "project_draft_conflict")]
    [InlineData("conflict", "project_draft_conflict")]
    [InlineData("remote", "project_branch_unavailable")]
    [Trait("Category", "Integration")]
    public async Task SyncChecksTheOriginalVolumeAndNeverApprovesOrRunsAnExecutor(string scenario, string? expected)
    {
        var uri = Environment.GetEnvironmentVariable("MAP_NATIVE_PROJECT_TEST_MONGO");
        Assert.False(string.IsNullOrWhiteSpace(uri), "请指定独占 MongoDB");
        var db = new MongoDbContext(uri!, "native_base_" + Guid.NewGuid().ToString("N"));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var (config, s, connections) = ProjectFixture();
        if (scenario == "failed") s.Status = InfraAgentSessionStatuses.Failed;
        using var responder = new SyncResponder(scenario);
        using var http = new HttpClient(responder);
        var service = new Service(db, NullLogger<Service>.Instance, connections.Object,
            Mock.Of<IInfraAgentRuntimeProfileService>(MockBehavior.Strict), null, Mock.Of<IInfraAgentRuntimeJobQueue>(MockBehavior.Strict),
            Mock.Of<IAgentToolRegistry>(), http, configuration: config, nativeGrants: Mock.Of<ITaskScopedRuntimeGrantIssuer>(MockBehavior.Strict));
        try
        {
            await db.InfraAgentSessions.InsertOneAsync(s, cancellationToken: ct);
            var old = (await service.ProjectDraftAsync("owner", s.Id, null, ct))!;
            if (scenario == "pending-publication")
            {
                await db.InfraAgentSessions.UpdateOneAsync(x => x.Id == s.Id,
                    Builders<InfraAgentSession>.Update.Set(x => x.ProjectRevision, old.Revision)
                        .Set(x => x.ProjectCommit, new string('d', 40)), cancellationToken: ct);
                old = (await service.ProjectDraftAsync("owner", s.Id, null, ct))!;
            }
            Assert.Equal(scenario is not ("busy" or "unmounted" or "running" or "pending-publication"), old.CanSyncBase);
            var request = new ProjectBaseSync(scenario == "stale" ? new string('a', 64) : old.Revision);
            Task<ProjectDraftView> Sync() => service.SyncProjectBaseAsync("owner", s.Id, request, ct);
            await Assert.ThrowsAsync<InfraAgentSessionException>(() => service.SyncProjectBaseAsync("other", s.Id, request, ct));
            if (expected == null)
            {
                responder.DuringSync = async () =>
                {
                    await Assert.ThrowsAsync<InfraAgentSessionException>(Sync);
                    await Assert.ThrowsAsync<InfraAgentSessionException>(() => service.ProjectDraftAsync("owner", s.Id, new(old.Revision), ct));
                    await Assert.ThrowsAsync<InfraAgentSessionException>(() => service.ArchiveAsync("owner", s.Id, ct));
                };
                var fresh = await Sync();
                Assert.NotEqual(old.Revision, fresh.Revision);
                Assert.Equal(new string('d', 40), fresh.Base);
                Assert.Equal(scenario, fresh.ExecutionStatus);
                Assert.Null(fresh.Commit);
                Assert.True(fresh.CanSyncBase);
                Assert.Equal(old.Files, fresh.Files);
                await Assert.ThrowsAsync<InfraAgentSessionException>(() => service.ProjectDraftAsync("owner", s.Id, new(old.Revision), ct));
            }
            else
            {
                var error = await Assert.ThrowsAsync<InfraAgentSessionException>(Sync);
                Assert.Equal(expected, error.ErrorCode);
                Assert.Equal(expected == "project_draft_conflict" ? 409 : 503, error.HttpStatus);
                Assert.DoesNotContain("not-public", error.Message);
            }
            var after = await db.InfraAgentSessions.Find(x => x.Id == s.Id).SingleAsync(ct);
            Assert.Equal(s.Status, after.Status);
            Assert.Null(after.ProjectReviewUntil);
            if (scenario != "pending-publication") Assert.Null(after.ProjectCommit);
            Assert.Equal(old.CanSyncBase && scenario != "stale" ? 1 : 0, responder.Syncs);
            var events = await db.InfraAgentEvents.Find(x => x.SessionId == s.Id).ToListAsync(ct);
            Assert.Equal(responder.Syncs, events.Count(e => e.PayloadJson.Contains("worker/sync-base")));
            Assert.DoesNotContain(events, e => e.PayloadJson.Contains("not-public") || e.PayloadJson.Contains("approval/"));
        }
        finally { await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName); }
    }

    private sealed class SyncResponder(string scenario) : HttpMessageHandler
    {
        public Func<Task>? DuringSync { get; set; }
        public int Syncs { get; private set; }
        private static readonly string Original = new('c', 40);
        private static readonly string Next = new('d', 40);
        private static string Digest(string head, string text) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(head + "\0note.md\0" + text))).ToLowerInvariant();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal("worker.example.org", request.RequestUri!.Host);
            Assert.Equal(HttpMethod.Post, request.Method);
            if (request.RequestUri.AbsolutePath == "/v1/project/draft")
            {
                var source = Syncs == 0 || scenario == "wrong-base" ? Original : Next;
                var text = scenario == "changed" && Syncs > 0 ? "changed" : "before";
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = JsonContent.Create(new { @base = source, digest = Digest(source, text),
                        files = new[] { new { path = "note.md", text, diff = "+before" } }, container = "bbbbbbbbbbbb",
                        volumeMounted = scenario != "unmounted", poolBusy = scenario == "busy",
                        executionStatus = scenario is "failed" or "running" ? scenario : "completed" })
                };
            }
            Assert.Equal("/v1/project/sync-base", request.RequestUri.AbsolutePath);
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var root = body.RootElement;
            Assert.Equal(6, root.EnumerateObject().Count());
            Assert.Equal("old", root.GetProperty("session").GetString());
            Assert.Equal("codex/dev", root.GetProperty("branch").GetString());
            Assert.Equal("org/repo", root.GetProperty("repository").GetString());
            Assert.Equal(Original, root.GetProperty("commit").GetString());
            Assert.Equal(Digest(Original, "before"), root.GetProperty("digest").GetString());
            if (DuringSync != null) await DuringSync();
            Syncs++;
            if (scenario is "conflict" or "remote")
                return new HttpResponseMessage(scenario == "conflict" ? HttpStatusCode.Conflict : HttpStatusCode.ServiceUnavailable)
                { Content = JsonContent.Create(new { detail = "not-public" }) };
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { @base = Next }) };
        }
    }

    private sealed class NativeReadResponder : HttpMessageHandler
    {
        public int Requests { get; private set; }
        public List<string?> DraftReads { get; } = [];
        public bool Changed { get; set; }
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri?.AbsolutePath == "/v1/project/draft")
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
                DraftReads.Add(body.RootElement.GetProperty("session").GetString());
                var source = new string('c', 40);
                var text = Changed ? "changed" : "before";
                var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                    System.Text.Encoding.UTF8.GetBytes(source + "\0note.md\0" + text))).ToLowerInvariant();
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = JsonContent.Create(new { @base = source, digest, files = new[] { new { path = "note.md", text, diff = "+before" } },
                        container = "bbbbbbbbbbbb", volumeMounted = true, poolBusy = false, executionStatus = "completed" })
                };
            }
            Requests++;
            const string sessions = "/api/projects/pool/agent-sessions";
            if (Requests < 3)
            {
                Assert.Equal(HttpMethod.Get, request.Method);
                Assert.Equal(sessions + "/old", request.RequestUri?.AbsolutePath);
                return new HttpResponseMessage(Requests == 1 ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.NotFound)
                { Content = JsonContent.Create(new { error = new { code = "session_not_found" } }) };
            }
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal(sessions, request.RequestUri?.AbsolutePath);
            using var payload = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            Assert.Equal("same", payload.RootElement.GetProperty("projectConversationId").GetString());
            Assert.True(payload.RootElement.GetProperty("resumeWorkspace").GetBoolean());
            var prior = Assert.Single(payload.RootElement.GetProperty("resumeMessages").EnumerateArray());
            Assert.Equal("prior", prior.GetProperty("content").GetString());
            return new HttpResponseMessage(HttpStatusCode.Created)
            { Content = JsonContent.Create(new { item = new { id = "new", status = "running", resumeMessagesAccepted = true } }) };
        }
    }

    [Fact]
    public void ReadingAnInterruptedDraftNeverEnablesAnActiveOrUnpairedSession()
    {
        var s = new InfraAgentSession
        {
            Status = InfraAgentSessionStatuses.Failed, ClientApp = "map-cloud-app",
            ConnectionId = "project-map", CdsSessionId = "cds-agent-test"
        };
        Assert.True(Service.CanReadFailedProject(s));
        s.ActiveMessageId = "busy";
        Assert.False(Service.CanReadFailedProject(s));
        s.ActiveMessageId = null;
        s.CleanupRequestedAt = DateTime.UtcNow;
        Assert.False(Service.CanReadFailedProject(s));
        s.CleanupRequestedAt = null;
        s.ProjectRecovery = new();
        Assert.False(Service.CanReadFailedProject(s));
        s.ProjectRecovery = null;
        s.ConnectionId = "shared";
        Assert.False(Service.CanReadFailedProject(s));
        Assert.False(Service.CanApproveExecution("failed"));
        Assert.False(Service.CanApproveExecution("running"));
        Assert.False(Service.CanApproveExecution("unexpected"));
        Assert.True(Service.CanApproveExecution("completed"));
        Assert.True(Service.CanApproveExecution(null)); // 旧工作卷没有原生执行记录
    }

    [Fact]
    public void ExistingProjectChoosesOnlyItsOwnConfiguredTools()
    {
        var cfg = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["alpha:CodexModel"] = "gpt-6.3-astra",
            ["alpha:ClaudeModel"] = "map-claude-sonnet-4.6",
            ["beta:ClaudeModel"] = "bad\nvalue"
        }).Build();
        Assert.Equal(new[] { "codex", "claude" }, Service.ConfiguredExecutors(cfg, "alpha:"));
        Assert.Empty(Service.ConfiguredExecutors(cfg, "beta:"));
        Assert.Empty(Service.ConfiguredExecutors(cfg, "missing:"));
    }

    [Fact]
    public void ExecutionConfirmationBindsUserMessageAndSelectedModel()
    {
        var proof = JsonSerializer.SerializeToElement(new { executor = "codex", model = "gpt-x",
            executionId = Guid.NewGuid().ToString("N"), messageHash = new string('a', 64) });
        Assert.True(Service.MatchesPreparation(proof, "codex", "gpt-x", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "claude", "gpt-x", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "codex", "gpt-y", new string('a', 64)));
        Assert.False(Service.MatchesPreparation(proof, "codex", "gpt-x", new string('b', 64)));
        Assert.False(Service.MatchesPreparation(JsonSerializer.SerializeToElement(new { bound = true }), "codex", "gpt-x", "x"));
    }

    [Fact]
    public void OnlyOneUnambiguousPublicPageMayOverrideThePreviewRoot()
    {
        var root = new Uri("https://preview.example.org");
        const string file = "prd-admin/public/trips/riverside.html";
        Assert.Equal("https://preview.example.org/trips/riverside.html", Service.ProjectPreview(root,
            Service.ProjectPagePath([file, "prd-admin/src/app.ts"])));
        Assert.Null(Service.ProjectPagePath([file, "prd-admin/public/other.html"]));
        Assert.Null(Service.ProjectPagePath(["private/page.html"]));
        foreach (var path in new[] { "//foreign.host/page.html", "/other.html", "../up.html",
            "trips/../file.html", "x.html?x", "a\\file.html", "https://foreign.host/page.html", "a%2f.html" })
            Assert.Equal(root.AbsoluteUri, Service.ProjectPreview(root, path));
    }
}
