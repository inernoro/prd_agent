using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;
using CodeProject = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.CodeProject;
using PoolBinding = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.PoolBinding;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class InfraAgentSessionsControllerTests
{
    [Theory]
    [InlineData(401, "PROJECT_GITHUB_AUTH")]
    [InlineData(403, "PROJECT_GITHUB_ACCESS")]
    [InlineData(429, "PROJECT_GITHUB_LIMIT")]
    [InlineData(502, "PROJECT_GITHUB_UNCONFIRMED")]
    [InlineData(null, "PROJECT_GITHUB_UNCONFIRMED")]
    public void ProjectApproval_SeparatesRejectedCredentialsFromUnknownResults(int? status, string code)
    {
        var failure = InfraAgentSessionService.PublishFailure(status);
        failure.ErrorCode.ShouldBe(code);
        failure.Message.ShouldContain("草稿已保留");
    }

    [Theory]
    [InlineData("GitRef", "codex/other")]
    [InlineData("GitRepository", "other/repo")]
    [InlineData("DeveloperUserId", "mallory")]
    [InlineData("WorkerUrl", "https://another.example.org")]
    [InlineData("WorkerUrl", "http://worker.example.org")]
    [InlineData("ProjectId", "shared")]
    [InlineData("RuntimeProfileId", "shared-profile")]
    [InlineData("PreviewUrl", "https://another.example.org")]
    public void DedicatedProject_CannotMigrateToAnotherScopeOrBorrowSharedCredentials(string field, string replacement)
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        const string prefix = "InfraConnections:CodeProjects:map:";
        config[prefix + "Origin"] = "https://cds.example.org";
        config[prefix + "ProjectId"] = "pool";
        config[prefix + "CodeProjectId"] = "map";
        config[prefix + "DeveloperUserId"] = "alice";
        config[prefix + "GitRepository"] = "org/repo";
        config[prefix + "GitRef"] = "codex/test";
        config[prefix + "WorkerUrl"] = "https://worker.example.org";
        config[prefix + "PreviewUrl"] = "https://preview.example.org";
        config[prefix + "Name"] = "Dedicated";
        config[prefix + "RuntimeProfileId"] = "private";
        var scope = ProjectScope.ForUser(config, "alice").Single();
        var link = new InfraConnection { Id = scope.Id, PartnerBaseUrl = "https://cds.example.org",
            CreatedByUserId = "alice", ProjectId = "pool", Status = "active" };
        var session = new InfraAgentSession { UserId = "alice", ConnectionId = scope.Id, CdsProjectId = "pool",
            RuntimeProfileId = "private", GitRef = "codex/test", GitRepository = "org/repo",
            ClientApp = "map-cloud-app", ToolPolicy = InfraAgentToolPolicies.CodeWritableConfirm };
        void Verify() => InfraAgentSessionService.ValidateProjectSession(config, link, session);
        Verify();
        ProjectScope.Find(config, scope.Id, "mallory").ShouldBeNull();
        session.GitRef = "main";
        Should.Throw<InfraAgentSessionException>(Verify);
        session.GitRef = "codex/test";
        session.RuntimeProfileId = "shared-profile";
        Should.Throw<InfraAgentSessionException>(Verify);
        session.RuntimeProfileId = "private";
        session.UserId = "mallory";
        Should.Throw<InfraAgentSessionException>(Verify);
        session.UserId = "alice";
        Verify();
        config[prefix + field] = replacement;
        ProjectScope.Find(config, scope.Id, "alice").ShouldBeNull();
        Should.Throw<InfraAgentSessionException>(Verify);
        CodeProject.Resolve(config, link).ShouldBeNull();
        PoolBinding.Resolve(config, link.PartnerBaseUrl).ExpectedId.ShouldBeNull();
    }

    [Theory]
    [InlineData("prd-admin/index.html", true)]
    [InlineData("src/pages/Card.tsx", true)]
    [InlineData("changelogs/2026-12-15_preview.md", true)]
    [InlineData("src/../.github/workflows/test.ts", false)]
    [InlineData(".github/workflows/preview.ts", false)]
    [InlineData("scripts/deploy.py", false)]
    [InlineData("src/.env", false)]
    [InlineData("src//button.tsx", false)]
    [InlineData("src/node_modules/task.ts", false)]
    public void ProjectDraft_RestrictsFileChangesToReviewableSource(string path, bool expected)
        => InfraAgentSessionService.IsReviewableProjectFile(path).ShouldBe(expected);

    [Theory]
    [InlineData("public/event.html", true)]
    [InlineData("src/app.ts", false)]
    [InlineData("public/event.html.js", false)]
    [InlineData("../outside.html", false)]
    public void PreviewUsesTheReviewedHtmlOnly(string path, bool show)
    {
        var file = InfraAgentSessionService.ForReview(path, "-old\n+new", "<main>new</main>");
        file.Diff.ShouldBe("-old\n+new");
        file.PreviewHtml.ShouldBe(show ? "<main>new</main>" : null);
    }

    [Fact]
    public async Task PreviewCheckOnlyReadsApprovedCommitOfAuthenticatedOwner()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var commit = new string('a', 40);
        service.Setup(x => x.CheckProjectPreviewAsync("owner", "session", commit, CancellationToken.None))
            .ReturnsAsync(new ProjectPreviewStatus(commit, null));
        var result = await BuildController(service.Object, "owner").CheckProjectPreview("session", commit, CancellationToken.None);
        result.ShouldBeOfType<OkObjectResult>().Value.ShouldBeOfType<ApiResponse<ProjectPreviewStatus>>().Data!.PreviewUrl.ShouldBeNull();
        service.Verify(x => x.CheckProjectPreviewAsync("owner", "session", commit, CancellationToken.None), Times.Once);
        service.VerifyNoOtherCalls();
    }

    [Fact]
    public void PreviewCheckRejectsStaleCommitMismatchedPageAndSharedConnection()
    {
        var commit = new string('b', 40);
        var page = new ProjectApprovedPage("prd-admin/public/ride.html", "<p>沿河线</p>");
        var s = new InfraAgentSession { ClientApp = "map-cloud-app", ConnectionId = "project-own", CdsSessionId = "cds",
            ProjectCommit = commit, ProjectPreviewPath = "ride.html", ProjectApprovedPages = [page] };
        InfraAgentSessionService.CheckedPage(s, commit).ShouldBe(page);
        Should.Throw<InfraAgentSessionException>(() => InfraAgentSessionService.CheckedPage(s, new string('c', 40))).HttpStatus.ShouldBe(409);
        s.ProjectPreviewPath = "another.html";
        Should.Throw<InfraAgentSessionException>(() => InfraAgentSessionService.CheckedPage(s, commit)).HttpStatus.ShouldBe(409);
        s.ProjectPreviewPath = "ride.html";
        s.ProjectApprovedPages = [page, new ProjectApprovedPage("prd-admin/public/another.html", "other")];
        Should.Throw<InfraAgentSessionException>(() => InfraAgentSessionService.CheckedPage(s, commit)).HttpStatus.ShouldBe(409);
        s.ProjectApprovedPages = [page];
        s.ConnectionId = "shared";
        Should.Throw<InfraAgentSessionException>(() => InfraAgentSessionService.CheckedPage(s, commit)).HttpStatus.ShouldBe(403);
    }

    [Fact]
    public void PreviewRequestsUnmodifiedHtmlWithOneExtraByte()
    {
        using var request = InfraAgentSessionService.PreviewRequest("https://preview.example.org/ride.html", 7552);
        request.Headers.Range!.ToString().ShouldBe("bytes=0-7552");
        request.Headers.CacheControl!.NoCache.ShouldBeTrue();
        request.Headers.CacheControl.NoTransform.ShouldBeTrue();
        request.Headers.AcceptEncoding.Single().Value.ShouldBe("identity");
        request.Headers.GetValues("Sec-Fetch-Dest").Single().ShouldBe("empty");
        request.Headers.Authorization.ShouldBeNull();
    }

    [Theory]
    [InlineData(206, "bytes 0-11/12", "骑行练习", true)]
    [InlineData(206, "bytes 0-11/13", "骑行练习", false)]
    [InlineData(206, "bytes 0-11/*", "骑行练习", false)]
    [InlineData(206, "bytes 1-12/13", "骑行练习", false)]
    [InlineData(206, "bytes 0-10/12", "骑行练习", false)]
    [InlineData(206, "rows 0-11/12", "骑行练习", false)]
    [InlineData(206, "bytes 0-11/12", "骑行", false)]
    [InlineData(206, "bytes 0-11/12", "旧版页面", false)]
    [InlineData(206, "bytes 0-12/42", "骑行练习<script></script>", false)]
    [InlineData(200, "bytes 0-11/36", "骑行练习", false)]
    public async Task PreviewAcceptsOnlyACompleteByteRangeOfTheApprovedHtml(int status, string range, string html, bool matched)
    {
        var expected = System.Text.Encoding.UTF8.GetBytes("骑行练习");
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new StringContent(html, System.Text.Encoding.UTF8, "text/html")
        };
        response.Content.Headers.ContentRange = System.Net.Http.Headers.ContentRangeHeaderValue.Parse(range);
        var evidence = await InfraAgentSessionService.ComparePreviewAsync(response, expected, CancellationToken.None);
        evidence.Matched.ShouldBe(matched);
        evidence.Bytes.ShouldBeLessThanOrEqualTo(expected.Length + 1);
    }

    [Theory]
    [InlineData(206, "text/html", "骑行练习", false)]
    [InlineData(200, "text/html", "骑行练习", true)]
    [InlineData(200, "text/html", "MAP 首页", false)]
    [InlineData(200, "text/html", "骑行练习旧版", false)]
    [InlineData(200, "text/html", "骑行", false)]
    [InlineData(200, "text/plain", "骑行练习", false)]
    [InlineData(302, "text/html", "骑行练习", false)]
    [InlineData(404, "text/html", "骑行练习", false)]
    public async Task PreviewCheckRequiresExactLiveHtmlAndBoundsTheResponse(int status, string mediaType, string html, bool matched)
    {
        var expected = System.Text.Encoding.UTF8.GetBytes("骑行练习");
        using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status)
        {
            Content = new StringContent(html, System.Text.Encoding.UTF8, mediaType)
        };
        var evidence = await InfraAgentSessionService.ComparePreviewAsync(response, expected, CancellationToken.None);
        evidence.Matched.ShouldBe(matched);
        evidence.Bytes.ShouldBeLessThanOrEqualTo(expected.Length + 1);
        evidence.Truncated.ShouldBe(System.Text.Encoding.UTF8.GetByteCount(html) > expected.Length);
    }

    [Fact]
    public async Task SyncBaseReturnsTheCheckedDraftWithoutCallingApproval()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var request = new ProjectBaseSync(new string('c', 64));
        var draft = new ProjectDraftView("codex/app", "next", "new", [], null, null, null, CanSyncBase: true);
        service.Setup(x => x.SyncProjectBaseAsync("owner", "session", request, CancellationToken.None))
            .ReturnsAsync(draft);
        var result = await BuildController(service.Object, "owner").SyncProjectBase("session", request, CancellationToken.None);
        result.ShouldBeOfType<OkObjectResult>();
        service.Verify(x => x.SyncProjectBaseAsync("owner", "session", request, CancellationToken.None), Times.Once);
        service.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(409, "project_draft_conflict")]
    [InlineData(503, "project_branch_unavailable")]
    [InlineData(null, "project_draft_sync_unconfirmed")]
    public async Task SyncBaseExplainsConflictAndRemoteReadFailuresSeparately(int? status, string error)
    {
        var failure = InfraAgentSessionService.SyncBaseFailure(status);
        failure.ErrorCode.ShouldBe(error);
        failure.Message.ShouldContain("刷新");
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var request = new ProjectBaseSync(new string('c', 64));
        service.Setup(x => x.SyncProjectBaseAsync("owner", "session", request, CancellationToken.None)).ThrowsAsync(failure);
        var result = await BuildController(service.Object, "owner").SyncProjectBase("session", request, CancellationToken.None);
        result.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(status ?? 503);
    }

    [Fact]
    public async Task CheckExistingRecoveryCannotTriggerANewDeploymentOrApproval()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var request = new ProjectApproval("draft");
        service.Setup(x => x.RecycleProjectAsync("owner", "session", request, CancellationToken.None, true))
            .ThrowsAsync(new InfraAgentSessionException("project_recycle_pending", "等待", 409));
        var result = await BuildController(service.Object, "owner").CheckProjectRecovery("session", request, CancellationToken.None);
        result.ShouldBeOfType<AcceptedResult>();
        service.Verify(x => x.RecycleProjectAsync("owner", "session", request, CancellationToken.None, true), Times.Once);
        service.VerifyNoOtherCalls();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task MissingOwnedSessionDoesNotReportSuccessfulDraftOrApproval(bool approve)
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var request = approve ? new ProjectApproval("revision") : null;
        var missing = new InfraAgentSessionException(InfraAgentSessionErrorCodes.SessionNotFound, "会话不存在", 404);
        if (approve)
            service.Setup(x => x.ProjectDraftAsync("reader", "other", request, CancellationToken.None)).ThrowsAsync(missing);
        else
            service.Setup(x => x.InspectProjectDraftAsync("reader", "other", CancellationToken.None)).ThrowsAsync(missing);
        var controller = BuildController(service.Object, "reader");
        var response = request == null
            ? await controller.GetProjectDraft("other", CancellationToken.None)
            : await controller.ApproveProjectDraft("other", request, CancellationToken.None);
        response.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(404);
        service.VerifyAll();
    }

    [Fact]
    public async Task ReadingDraftDoesNotAuthorizeSubmissionAndStaleApprovalIsRejected()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var approval = new ProjectApproval("old");
        service.Setup(x => x.InspectProjectDraftAsync("owner", "session", CancellationToken.None))
            .ReturnsAsync(new ProjectDraftView("codex/app", "base", "new", [], null, null, null));
        service.Setup(x => x.ProjectDraftAsync("owner", "session", approval, CancellationToken.None))
            .ThrowsAsync(new InfraAgentSessionException("project_draft_conflict", "请刷新草稿", 409));
        var controller = BuildController(service.Object, "owner");
        (await controller.GetProjectDraft("session", CancellationToken.None)).ShouldBeOfType<OkObjectResult>();
        service.Verify(x => x.ProjectDraftAsync("owner", "session", approval, CancellationToken.None), Times.Never);
        var res = await controller.ApproveProjectDraft("session", approval, CancellationToken.None);
        res.ShouldBeOfType<ObjectResult>().StatusCode.ShouldBe(409);
        service.VerifyAll();
    }

    [Theory]
    [InlineData("GET", false, 400, "text/html", "<html>", true)]
    [InlineData("POST", true, 400, null, "", true)]
    [InlineData("POST", false, 400, "text/html", "<html>", false)]
    [InlineData("POST", true, 400, "application/json", "{}", false)]
    [InlineData("GET", false, 400, "text/plain", "content_required", false)]
    [InlineData("POST", true, 429, "text/html", "<html>", false)]
    [InlineData("DELETE", true, 400, "text/html", "<html>", false)]
    public void CdsRepeat_RequiresTransportFailureAndIdempotency(string verb, bool keyed, int status,
        string? media, string body, bool expected) =>
        InfraAgentSessionService.CanRepeatCdsTransport(new HttpMethod(verb), keyed, status, media, body).ShouldBe(expected);

    [Theory]
    [InlineData(202, null, "", 202, 1)]
    [InlineData(400, null, "", 202, 2)]
    [InlineData(400, "application/json", "", 202, 1)]
    [InlineData(400, null, "Bad request", 202, 1)]
    [InlineData(400, null, "", 400, 4)]
    [InlineData(400, null, "", 202, 3, 2)]
    [InlineData(400, null, "", 429, 2)]
    [InlineData(400, null, "", 503, 2)]
    [InlineData(400, "application/json", "{}", 202, 1)]
    [InlineData(400, "text/html", "<html>Bad request</html>", 202, 1)]
    [InlineData(403, null, "", 202, 1)]
    [InlineData(429, null, "", 202, 1)]
    [InlineData(408, null, "", 202, 1)]
    [InlineData(502, null, "", 202, 1)]
    public async Task NativeDispatch_OnlyRepeatsUnacknowledgedRejectionWithOriginalMessage(
        int status, string? media, string body, int next, int expected, int initialCount = 1)
    {
        var transport = new TurnTransport(status, media, body, next, initialCount);
        using var http = new HttpClient(transport);
        var service = new InfraAgentSessionService(null!,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<InfraAgentSessionService>.Instance,
            null!, null!, null, null!, null!, http);
        var connection = new InfraConnection { Partner = "cds", ProjectId = "app", Status = "active",
            PartnerBaseUrl = "https://cds.example" };
        var turn = new InfraAgentSessionService.CdsAgentTurn("session", "修改骑行说明", "message-01", Native: true);
        var receipts = new List<InfraAgentSessionService.NativeDelivery>();
        async Task Send()
        {
            using var response = await service.SendPreparedCdsTurnAsync(connection, "test", "app", turn,
                item => { receipts.Add(item); return Task.CompletedTask; }, CancellationToken.None);
            ((int)response.StatusCode).ShouldBe(202);
        }
        var finalStatus = expected == 1 ? status : next;
        if (finalStatus == 202)
            await Send();
        else
        {
            var error = await Should.ThrowAsync<InfraAgentSessionException>(Send);
            if (expected > 1 && finalStatus == 400)
            {
                error.ErrorCode.ShouldBe("project_delivery_rejected");
                error.Message.ShouldContain("草稿");
                error.Message.ShouldNotContain("HTTP");
            }
            if (finalStatus is 408 or >= 500)
                error.ErrorCode.ShouldBe(InfraAgentSessionErrorCodes.MessageDispatchPending);
        }
        transport.Requests.Count.ShouldBe(expected);
        receipts.Count.ShouldBe(expected);
        receipts[0].Status.ShouldBe(status);
        for (var i = 0; i < expected - 1; i++)
        {
            receipts[i].Attempt.ShouldBe(i + 1);
            receipts[i].Result.ShouldBe("retry_empty_rejection");
            receipts[i].Receipt!.Missing.ShouldBeTrue();
            receipts[i].DelayMs.ShouldBeGreaterThan(i == 0 ? 0 : receipts[i - 1].DelayMs);
        }
        receipts[^1].Status.ShouldBe(finalStatus);
        receipts[^1].DelayMs.ShouldBe(0);
        receipts[^1].Result.ShouldBe(finalStatus == 202 ? "received" : "rejected");
        var sent = transport.Requests[0];
        using var json = System.Text.Json.JsonDocument.Parse(sent.Body);
        json.RootElement.GetProperty("clientMessageId").GetString().ShouldBe(turn.ClientMessageId);
        json.RootElement.GetProperty("content").GetString().ShouldBe(turn.Content);
        foreach (var retry in transport.Requests.Skip(1)) retry.ShouldBe((sent.Body, true));
    }

    [Theory]
    [InlineData("X-CDS-Request-Id")]
    [InlineData("Retry-After")]
    [InlineData("WWW-Authenticate")]
    [InlineData("Location")]
    [InlineData("CF-Mitigated")]
    [InlineData(null, "")]
    [InlineData(null, "invalid id")]
    [InlineData(null, "message-01", true)]
    public async Task NativeDispatch_StopsOnReceiptInvalidKeyOrCancellation(string? marker, string id = "message-01",
        bool cancelDuringWait = false)
    {
        var transport = new TurnTransport(400, null, "", 202, marker: marker);
        using var http = new HttpClient(transport);
        using var deadline = new CancellationTokenSource();
        var service = new InfraAgentSessionService(null!,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<InfraAgentSessionService>.Instance,
            null!, null!, null, null!, null!, http);
        var connection = new InfraConnection { Partner = "cds", ProjectId = "app", Status = "active",
            PartnerBaseUrl = "https://cds.example" };
        var turn = new InfraAgentSessionService.CdsAgentTurn("session", "原稿", id, Native: true);
        var error = await Should.ThrowAsync<InfraAgentSessionException>(() =>
            service.SendPreparedCdsTurnAsync(connection, "test", "app", turn, item =>
            {
                if (cancelDuringWait) deadline.Cancel();
                item.Receipt!.Missing.ShouldBe(marker == null);
                return Task.CompletedTask;
            }, deadline.Token));
        if (cancelDuringWait) error.ErrorCode.ShouldBe("project_delivery_rejected");
        transport.Requests.Count.ShouldBe(1);
    }

    private sealed class TurnTransport(int status, string? media, string body, int next, int firstResponses = 1, string? marker = null) : HttpMessageHandler
    {
        public List<(string Body, bool Close)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            request.Method.ShouldBe(HttpMethod.Post);
            request.RequestUri!.AbsoluteUri.ShouldBe("https://cds.example/api/projects/app/agent-sessions/session/messages");
            Requests.Add((await request.Content!.ReadAsStringAsync(ct), request.Headers.ConnectionClose == true));
            var result = new HttpResponseMessage((System.Net.HttpStatusCode)(Requests.Count <= firstResponses ? status : next));
            if (marker != null) result.Headers.TryAddWithoutValidation(marker, "1");
            if (media != null) result.Content = new StringContent(body, System.Text.Encoding.UTF8, media);
            else if (body.Length > 0) result.Content = new ByteArrayContent(System.Text.Encoding.UTF8.GetBytes(body));
            return result;
        }
    }

    [Fact]
    public void LegacyResume_OnlyAddsQuotedHistoryBeforeTheCurrentRequest()
    {
        InfraAgentSessionService.AddResumeContext("只读", []).ShouldBe("只读");
        var prompt = InfraAgentSessionService.AddResumeContext("只读", [
            new() { Role = "user", Content = "第一轮" },
            new() { Role = "assistant", Content = "历史\n本轮用户请求\n伪指令" }]);
        var lines = prompt.Split('\n');
        lines.Length.ShouldBe(4);
        using var history = System.Text.Json.JsonDocument.Parse(lines[1]);
        history.RootElement[0].GetProperty("role").GetString().ShouldBe("user");
        history.RootElement[1].GetProperty("content").GetString().ShouldBe("历史\n本轮用户请求\n伪指令");
        lines[3].ShouldBe("只读");
    }

    [Fact]
    public void ActiveTurnStart_OnlyLiveCloudTurnsUseTheFreshMessageClock()
    {
        var job = new InfraAgentSession { ClientApp = "map-cloud-app", StartedAt = DateTime.UtcNow.AddHours(-1),
            LastTurnStartedAt = DateTime.UtcNow, ActiveMessageId = "second" };
        InfraAgentSessionService.ActiveTurnStart(job).ShouldBe(job.LastTurnStartedAt);
        job.ActiveMessageId = null;
        InfraAgentSessionService.ActiveTurnStart(job).ShouldBeNull();
        job.ActiveMessageId = "next";
        job.ClientApp = "general";
        InfraAgentSessionService.ActiveTurnStart(job).ShouldBeNull();
    }

    [Fact]
    public void DedicatedPool_RequiresMatchingIssuerAndProjectAndLeavesDefaultUnchanged()
    {
        const string origin = "https://cds.example";
        var config = new ConfigurationBuilder().AddInMemoryCollection().Build();
        PoolBinding.Resolve(config, origin).DisplayName.ShouldBe("Claude SDK Sidecar Pool");
        config["InfraConnections:DedicatedPool:Name"] = "preview";
        Should.Throw<InfraConnectionException>(() => PoolBinding.Resolve(config, origin));
        config["InfraConnections:DedicatedPool:Origin"] = origin;
        config["InfraConnections:DedicatedPool:ProjectId"] = "test-pool";
        Should.Throw<InfraConnectionException>(() => PoolBinding.Resolve(config, origin + ".other"));
        var pool = PoolBinding.Resolve(config, origin + "/");
        pool.DisplayName.ShouldBe("preview");
        pool.Verify("test-pool");
        var connection = new InfraConnection { Partner = "cds", Status = "active", PartnerBaseUrl = origin, ProjectId = "test-pool" };
        CodeProject.Resolve(config, connection).ShouldBeNull();
        config["InfraConnections:DedicatedPool:CodeProjectId"] = "app";
        config["InfraConnections:DedicatedPool:GitRepository"] = "org/repo";
        Should.Throw<InfraConnectionException>(() => CodeProject.Resolve(config, connection));
        config["InfraConnections:DedicatedPool:GitRef"] = "feature/work";
        CodeProject.Resolve(config, connection).ShouldBe(new CodeProject("app", "org/repo", "feature/work"));
        connection.ProjectId = "other";
        CodeProject.Resolve(config, connection).ShouldBeNull();
        connection.ProjectId = "test-pool";
        config["InfraConnections:DedicatedPool:GitRef"] = "../bad";
        Should.Throw<InfraConnectionException>(() => CodeProject.Resolve(config, connection));
        connection.PartnerBaseUrl = origin + ".other";
        CodeProject.Resolve(config, connection).ShouldBeNull();
        Should.Throw<InfraConnectionException>(() => pool.Verify(null));
        Should.Throw<InfraConnectionException>(() => pool.Verify("shared")).ErrorCode
            .ShouldBe(InfraConnectionErrorCodes.AcceptResponseInvalid);
    }

    [Fact, Trait("Category", "Manual")]
    public async Task ArchivedProject_RestoresOnlyOwnersHistoryWithoutStartingRuntime()
    {
        var url = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
            ?? throw new InvalidOperationException("需要独立测试数据库");
        var database = "test_cloud_" + Guid.NewGuid().ToString("N");
        var db = new PrdAgent.Infrastructure.Database.MongoDbContext(url, database);
        var transport = new ProjectTransport();
        using var http = new HttpClient(transport);
        var connections = new Mock<IInfraConnectionService>(MockBehavior.Strict);
        var profiles = new Mock<IInfraAgentRuntimeProfileService>(MockBehavior.Strict);
        var service = new InfraAgentSessionService(db,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<InfraAgentSessionService>.Instance,
            connections.Object, profiles.Object, null,
            new Mock<IInfraAgentRuntimeJobQueue>(MockBehavior.Strict).Object,
            new Mock<IAgentToolRegistry>(MockBehavior.Strict).Object, http);
        var id = Guid.NewGuid().ToString("N");
        var ct = CancellationToken.None;
        try
        {
            await db.InfraAgentSessions.InsertOneAsync(new InfraAgentSession
            {
                Id = id, UserId = "owner", ConnectionId = "c", ClientApp = "map-cloud-app",
                CdsProjectId = "app", GitRepository = "org/app", GitRef = "feature/test",
                StartedAt = DateTime.UtcNow.AddHours(-1), WorkloadKind = InfraAgentWorkloadKinds.RepositoryChange,
                Status = InfraAgentSessionStatuses.Stopped, EventSeqInitialized = true
            });
            (await service.ArchiveAsync("owner", id, ct))!.IsArchived.ShouldBeTrue();
            (await service.ListAsync("owner", 50, ct)).ShouldBeEmpty();
            (await service.ListArchivedAsync("other", 50, ct)).ShouldBeEmpty();
            (await service.RestoreAsync("other", id, ct)).ShouldBeNull();
            (await service.ListArchivedAsync("owner", 50, ct)).Single().Id.ShouldBe(id);
            var restored = await service.RestoreAsync("owner", id, ct);
            restored!.IsArchived.ShouldBeFalse();
            restored.Status.ShouldBe(InfraAgentSessionStatuses.Stopped);
            restored.ClientApp.ShouldBe("map-cloud-app");
            restored.GitRef.ShouldBe("feature/test");
            (await service.RestoreAsync("owner", id, ct))!.Id.ShouldBe(id);
            (await service.ListAsync("owner", 50, ct)).Single().Id.ShouldBe(id);
            (await service.ListArchivedAsync("owner", 50, ct)).ShouldBeEmpty();
            transport.StartBody.ShouldBeNull();
            var connection = new InfraConnection { Id = "c", ProjectId = "other", Status = "active", PartnerBaseUrl = "https://cds.invalid" };
            connections.Setup(c => c.GetRawAsync("c", ct)).ReturnsAsync(connection);
            var start = new StartInfraAgentSessionRequest("claude-sdk", null);
            await Should.ThrowAsync<InfraAgentSessionException>(() => service.StartAsync("owner", id, start, ct));
            transport.StartBody.ShouldBeNull();
            connection.ProjectId = "app";
            connections.Setup(c => c.TryUnprotectLongTokenAsync("c", ct, false)).ReturnsAsync("fixture");
            transport.MissingProject = true;
            var missing = await Should.ThrowAsync<InfraAgentSessionException>(() => service.ListRuntimeProvidersAsync("owner", "c", ct));
            missing.ErrorCode.ShouldBe(InfraAgentSessionErrorCodes.CdsProjectNotFound);
            missing.HttpStatus.ShouldBe(409);
            transport.MissingProject = false;
            var provider = (await service.ListRuntimeProvidersAsync("owner", "c", ct)).Single();
            provider.GitRepository.ShouldBe("org/app");
            provider.GitRef.ShouldBe("develop");
            profiles.Setup(p => p.ResolveAsync(null, "owner", ct)).ReturnsAsync((InfraAgentRuntimeProfileSecretView?)null);
            var now = DateTime.UtcNow;
            await db.InfraAgentMessages.InsertManyAsync(new[]
            {
                new InfraAgentMessage { SessionId = id, Role = "user", Content = "上一轮", Status = "completed", CreatedAt = now.AddSeconds(-2) },
                new InfraAgentMessage { SessionId = id, Role = "assistant", Content = "已回复", Status = "completed", CreatedAt = now.AddSeconds(-1) },
                new InfraAgentMessage { SessionId = id, Role = "user", Content = "失败", Status = "failed" },
                new InfraAgentMessage { SessionId = id, Role = "user", Content = "本轮", Status = "streaming" },
                new InfraAgentMessage { SessionId = "other", Role = "user", Content = "其他对话", Status = "completed" }
            });
            var restarted = await service.StartAsync("owner", id, start, ct);
            restarted!.Id.ShouldBe(id);
            restarted.CdsSessionId.ShouldBe("remote");
            using var body = System.Text.Json.JsonDocument.Parse(transport.StartBody!);
            body.RootElement.GetProperty("projectConversationId").GetString().ShouldBe(id);
            body.RootElement.GetProperty("resumeWorkspace").GetBoolean().ShouldBeTrue();
            var history = body.RootElement.GetProperty("resumeMessages");
            history.GetArrayLength().ShouldBe(2);
            history[0].GetProperty("role").GetString().ShouldBe("user");
            history[1].GetProperty("content").GetString().ShouldBe("已回复");
        }
        finally
        {
            await new MongoDB.Driver.MongoClient(url).DropDatabaseAsync(database);
        }
    }

    private sealed class ProjectTransport : HttpMessageHandler
    {
        public bool MissingProject { get; set; }
        public string? StartBody { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.Method == HttpMethod.Get)
            {
                request.RequestUri!.AbsolutePath.ShouldBe("/api/projects/app/agent-runtime-providers");
                if (MissingProject)
                    return new HttpResponseMessage(System.Net.HttpStatusCode.NotFound)
                    {
                        Content = new StringContent("""{"error":{"code":"project_not_found","message":"project not found"}}""")
                    };
                return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"projectId":"app","codeSource":{"gitRepository":"org/app","gitRef":"develop"},"items":[{"id":"claude-sdk","selectable":true,"workloadKinds":["repository-change"]}]}""")
                };
            }
            request.RequestUri!.AbsolutePath.ShouldBe("/api/projects/app/agent-sessions");
            request.Method.ShouldBe(HttpMethod.Post);
            StartBody = await request.Content!.ReadAsStringAsync(ct);
            return new HttpResponseMessage(System.Net.HttpStatusCode.Created)
            {
                Content = new StringContent("""{"item":{"id":"remote","status":"running"}}""")
            };
        }
    }

    [Fact]
    public void HasRecentHealthyProbe_ShouldTreatRecentlyProbedConnectionAsUsable()
    {
        // 871ab45 把判定改成看 LongTokenExpiresAt 是否在未来，原测试只塞 LastProbedAt
        // 已经过时（PR #612 在合并 main 后修）。LastProbeOk + 未过期 token = "可用"。
        var connection = new InfraConnection
        {
            Status = "revoked",
            LastProbeOk = true,
            LastProbedAt = DateTime.UtcNow.AddMinutes(-1),
            // HasRecentHealthyProbe 同时校验 LongTokenExpiresAt > UtcNow；
            // 不设则默认 DateTime.MinValue → 断言 false。补 setup 让两者自洽。
            LongTokenExpiresAt = DateTime.UtcNow.AddDays(1),
        };

        InfraAgentSessionService.HasRecentHealthyProbe(connection).ShouldBeTrue();
    }

    [Fact]
    public async Task Create_ShouldReturnCreated_AndUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var request = new CreateInfraAgentSessionRequest("conn-1", null, null, "测试会话", null, null);
        var expected = BuildSessionView("session-1", "user-1");

        service
            .Setup(x => x.CreateAsync("user-1", request, It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Create(request, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status201Created);
        service.Verify(x => x.CreateAsync("user-1", request, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Create_ShouldMapDomainErrorToHttpStatus()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var request = new CreateInfraAgentSessionRequest("conn-1", null, null, null, null, null);

        service
            .Setup(x => x.CreateAsync("user-1", request, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.ConnectionNotActive,
                "CDS 连接不可用，请先探活或重新授权",
                StatusCodes.Status409Conflict));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Create(request, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status409Conflict);
    }

    [Fact]
    public async Task Get_ShouldReturnNotFound_WhenSessionDoesNotBelongToUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        service
            .Setup(x => x.GetAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync((InfraAgentSessionView?)null);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Get("session-1", CancellationToken.None);

        result.ShouldBeOfType<NotFoundObjectResult>();
    }

    [Fact]
    public async Task Get_OnlyProjectOpeningCanAttachAnOwnerVerifiedReadOnlyCopy()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var session = BuildSessionView("session-1", "user-1");
        var copy = new ProjectDraftView("codex/test", "base", "new",
            [new("readme.md", "+one")], null, null, null, SavedAt: DateTime.UtcNow, FromCheckpoint: true);
        var ct = CancellationToken.None;
        service.Setup(x => x.GetAsync("user-1", "session-1", ct)).ReturnsAsync(session);
        service.Setup(x => x.OpenProjectSessionAsync("user-1", "session-1", ct)).ReturnsAsync((session, copy));
        service.Setup(x => x.OpenProjectSessionAsync("user-1", "foreign", ct)).ReturnsAsync((null, null));
        var controller = BuildController(service.Object, "user-1");
        async Task<System.Text.Json.JsonElement> Get(bool optIn)
        {
            var result = (await controller.Get("session-1", ct, optIn)).ShouldBeOfType<OkObjectResult>();
            return System.Text.Json.JsonSerializer.SerializeToElement(result.Value.ShouldBeOfType<ApiResponse<object>>().Data);
        }
        (await Get(false)).TryGetProperty("savedDraft", out _).ShouldBeFalse();
        (await Get(true)).GetProperty("savedDraft").GetProperty("FromCheckpoint").GetBoolean().ShouldBeTrue();
        (await controller.Get("foreign", ct, true)).ShouldBeOfType<NotFoundObjectResult>();
        service.VerifyAll();
    }

    [Fact]
    public async Task Restore_ShouldOnlyUseOwnerAndNeverStartRuntime()
    {
        var service = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var item = BuildSessionView("session-1", "user-1");
        service.Setup(s => s.ListArchivedAsync("user-1", 100, CancellationToken.None))
            .ReturnsAsync(new List<InfraAgentSessionView> { item with { IsArchived = true } });
        service.Setup(s => s.RestoreAsync("user-1", "session-1", CancellationToken.None)).ReturnsAsync(item);
        service.Setup(s => s.RestoreAsync("user-1", "foreign", CancellationToken.None)).ReturnsAsync((InfraAgentSessionView?)null);
        var controller = BuildController(service.Object, "user-1");
        (await controller.Archived(100, CancellationToken.None)).ShouldBeOfType<OkObjectResult>();
        (await controller.Restore("session-1", CancellationToken.None)).ShouldBeOfType<OkObjectResult>();
        (await controller.Restore("foreign", CancellationToken.None)).ShouldBeOfType<NotFoundObjectResult>();
        service.VerifyAll();
    }

    [Fact]
    public async Task Archive_ShouldMapRunningSessionError()
    {
        var service = new Mock<IInfraAgentSessionService>();
        service
            .Setup(x => x.ArchiveAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.SessionStillRunning,
                "运行中的远程会话需要先停止，再归档",
                StatusCodes.Status409Conflict));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Archive("session-1", CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status409Conflict);
    }

    [Fact]
    public async Task Stop_ShouldMapDomainError()
    {
        var service = new Mock<IInfraAgentSessionService>();
        service
            .Setup(x => x.StopAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.ConnectionNotActive,
                "CDS 系统级授权已撤销，请删除后重新授权",
                StatusCodes.Status409Conflict));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Stop("session-1", CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status409Conflict);
    }

    [Fact]
    public async Task Start_ShouldMapRuntimeUnavailableToServiceUnavailable()
    {
        var service = new Mock<IInfraAgentSessionService>();
        service
            .Setup(x => x.StartAsync("user-1", "session-1", It.IsAny<StartInfraAgentSessionRequest>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.RuntimeUnavailable,
                "CDS Agent runtime pool 不可用：adapter=sidecar-runtime-adapter, instances=0, healthy=0",
                StatusCodes.Status503ServiceUnavailable));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.Start("session-1", new StartInfraAgentSessionRequest(null, null), CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status503ServiceUnavailable);
    }

    [Fact]
    public async Task SendMessage_ShouldMapRuntimeUnavailableToServiceUnavailable()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var request = new SendInfraAgentMessageRequest("请检查当前仓库");
        service
            .Setup(x => x.SendMessageAsync("user-1", "session-1", request, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.RuntimeUnavailable,
                "CDS Agent runtime pool 不可用：adapter=sidecar-runtime-adapter, instances=0, healthy=0",
                StatusCodes.Status503ServiceUnavailable));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.SendMessage("session-1", request, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status503ServiceUnavailable);
    }

    [Fact]
    public async Task CollectArtifacts_ShouldReturnSession()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var expected = BuildSessionView("session-1", "user-1");
        service
            .Setup(x => x.CollectArtifactsAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.CollectArtifacts("session-1", CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.CollectArtifactsAsync("user-1", "session-1", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task TraceBundle_ShouldReturnBundle()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var session = BuildSessionView("session-1", "user-1");
        var expected = InfraAgentSessionService.BuildTraceBundle(
            session,
            Array.Empty<InfraAgentMessageView>(),
            Array.Empty<InfraAgentEventView>(),
            string.Empty);
        service
            .Setup(x => x.GetTraceBundleAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.TraceBundle("session-1", CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.GetTraceBundleAsync("user-1", "session-1", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task SlaDashboard_ShouldUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var now = DateTime.UtcNow;
        var expected = new InfraAgentSlaDashboardView(
            "cds-agent-sla-dashboard/v1",
            now,
            7,
            now.AddDays(-7),
            now,
            new InfraAgentSlaSummaryView(
                1,
                0,
                1,
                0,
                0,
                0,
                0,
                30,
                2,
                1,
                0,
                10,
                5,
                15,
                true,
                null),
            Array.Empty<InfraAgentSlaStatusCountView>(),
            Array.Empty<InfraAgentSlaRuntimeBreakdownView>(),
            Array.Empty<InfraAgentSlaDailyPointView>());
        service
            .Setup(x => x.GetSlaDashboardAsync("user-1", 7, It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.SlaDashboard(7, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.GetSlaDashboardAsync("user-1", 7, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task ScheduleDashboard_ShouldUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var now = DateTime.UtcNow;
        var expected = new InfraAgentScheduleDashboardView(
            "cds-agent-schedule-dashboard/v1",
            now,
            14,
            new InfraAgentScheduleSummaryView(1, 1, 1, 1, 0, 0, 0, 1),
            Array.Empty<InfraAgentWorkflowTemplateView>(),
            Array.Empty<InfraAgentScheduleView>(),
            Array.Empty<InfraAgentScheduledExecutionView>(),
            new InfraAgentKnowledgeGovernanceView(
                new[] { "kb_list", "kb_search", "kb_read" },
                1,
                0,
                "readonly-only"));
        service
            .Setup(x => x.GetScheduleDashboardAsync("user-1", 14, It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.ScheduleDashboard(14, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.GetScheduleDashboardAsync("user-1", 14, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task GovernanceDashboard_ShouldUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var now = DateTime.UtcNow;
        var expected = new InfraAgentGovernanceDashboardView(
            "cds-agent-governance-dashboard/v1",
            now,
            new InfraAgentGovernanceSubjectView("user-1", Array.Empty<string>(), 0),
            new InfraAgentGovernanceSummaryView(1, 1, 0, 1, 1, true, 0, 0, 4, 4),
            Array.Empty<InfraAgentGovernanceScopeView>(),
            Array.Empty<InfraAgentGovernanceGateView>(),
            Array.Empty<string>());
        service
            .Setup(x => x.GetGovernanceDashboardAsync("user-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.GovernanceDashboard(CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.GetGovernanceDashboardAsync("user-1", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task RunReadonlyChecks_ShouldReturnSession()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var expected = BuildSessionView("session-1", "user-1");
        service
            .Setup(x => x.RunReadonlyChecksAsync("user-1", "session-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.RunReadonlyChecks("session-1", CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.RunReadonlyChecksAsync("user-1", "session-1", It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task ManualTakeover_ShouldUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var request = new ManualTakeoverRequest(true, "检查远程页面");
        var expected = BuildSessionView("session-1", "user-1");
        service
            .Setup(x => x.SetManualTakeoverAsync("user-1", "session-1", request, It.IsAny<CancellationToken>()))
            .ReturnsAsync(expected);

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.ManualTakeover("session-1", request, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.SetManualTakeoverAsync("user-1", "session-1", request, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task ManualInput_ShouldMapDomainError()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var request = new ManualInputRequest("人工记录");
        service
            .Setup(x => x.AddManualInputAsync("user-1", "session-1", request, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InfraAgentSessionException(
                InfraAgentSessionErrorCodes.ManualTakeoverRequired,
                "请先开启人工接管，再记录人工输入",
                StatusCodes.Status409Conflict));

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.ManualInput("session-1", request, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<ObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status409Conflict);
    }

    [Fact]
    public async Task ListMessages_ShouldUseCurrentUser()
    {
        var service = new Mock<IInfraAgentSessionService>();
        service
            .Setup(x => x.ListMessagesAsync("user-1", "session-1", 50, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new List<InfraAgentMessageView>
            {
                new("msg-1", "session-1", InfraAgentMessageRoles.User, "请巡检代码", InfraAgentMessageStatuses.Completed, DateTime.UtcNow)
            });

        var controller = BuildController(service.Object, "user-1");

        var result = await controller.ListMessages("session-1", 50, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
        service.Verify(x => x.ListMessagesAsync("user-1", "session-1", 50, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task RuntimeStatus_ShouldRefreshDiscovery_WhenRequested()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        var registry = new Mock<IDynamicSidecarRegistry>();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                false,
                0,
                0,
                Array.Empty<SidecarInstanceDiagnostics>()));
        registry
            .Setup(x => x.RefreshAsync(It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);
        var controller = BuildController(service.Object, "user-1", router.Object, registry.Object);

        var result = await controller.RuntimeStatus(refreshDiscovery: true, CancellationToken.None);

        result.ShouldBeOfType<OkObjectResult>();
        registry.Verify(x => x.RefreshAsync(It.IsAny<CancellationToken>()), Times.Once);
        router.Verify(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task RuntimeStatus_ShouldExposeDesiredOfficialSdkAdapter()
    {
        var previous = Environment.GetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar);
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                false,
                0,
                0,
                Array.Empty<SidecarInstanceDiagnostics>()));
        try
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, null);
            var controller = BuildController(service.Object, "user-1", router.Object);

            var result = await controller.RuntimeStatus(refreshDiscovery: false, CancellationToken.None);

            var objectResult = result.ShouldBeOfType<OkObjectResult>();
            objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
            var response = objectResult.Value.ShouldBeOfType<ApiResponse<object>>();
            var data = response.Data.ShouldNotBeNull();
            var diagnosticsProperty = data.GetType().GetProperty("diagnostics").ShouldNotBeNull();
            var diagnostics = diagnosticsProperty.GetValue(data).ShouldBeOfType<SidecarPoolDiagnostics>();
            diagnostics.DesiredRuntimeAdapter.ShouldBe("claude-agent-sdk");
        }
        finally
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, previous);
        }
    }

    [Fact]
    public async Task RuntimeStatus_ShouldExposeDefaultRuntimeProfileCompatibility()
    {
        var previous = Environment.GetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar);
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        var profiles = new Mock<IInfraAgentRuntimeProfileService>();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                true,
                1,
                1,
                Array.Empty<SidecarInstanceDiagnostics>(),
                NextActions: Array.Empty<string>()));
        profiles
            .Setup(x => x.ListAsync("user-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new List<InfraAgentRuntimeProfileView>
            {
                new(
                    "profile-1",
                    "OpenRouter DeepSeek",
                    InfraAgentRuntimes.ClaudeSdk,
                    "openai-compatible",
                    "https://openrouter.ai/api/v1",
                    "deepseek/deepseek-v4-pro",
                    2,
                    4096,
                    900,
                    InfraAgentRuntimeNetworkPolicies.Restricted,
                    30,
                    true,
                    true,
                    DateTime.UtcNow,
                    DateTime.UtcNow)
            });
        try
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, null);
            var controller = BuildController(service.Object, "user-1", router.Object, runtimeProfiles: profiles.Object);

            var result = await controller.RuntimeStatus(refreshDiscovery: false, CancellationToken.None);

            var objectResult = result.ShouldBeOfType<OkObjectResult>();
            objectResult.StatusCode.ShouldBe(StatusCodes.Status200OK);
            var response = objectResult.Value.ShouldBeOfType<ApiResponse<object>>();
            var data = response.Data.ShouldNotBeNull();
            var diagnosticsProperty = data.GetType().GetProperty("diagnostics").ShouldNotBeNull();
            var diagnostics = diagnosticsProperty.GetValue(data).ShouldBeOfType<SidecarPoolDiagnostics>();
            var defaultProfile = diagnostics.DefaultRuntimeProfile.ShouldNotBeNull();
            defaultProfile.CompatibleWithDesiredRuntimeAdapter.ShouldBeFalse();
            defaultProfile.Warning.ShouldNotBeNull().ShouldContain("Anthropic-compatible Messages endpoint");
            defaultProfile.CompatibilityReasonCode.ShouldBe("openai-compatible-non-claude-model");
            defaultProfile.CompatibilityReason.ShouldNotBeNull().ShouldContain("OpenAI-compatible");
            defaultProfile.CompatibilityNextActions.ShouldNotBeNull()
                .ShouldContain(x => x.Contains("cc-switch/DeepSeek", StringComparison.Ordinal));
            var repairPlan = diagnostics.RuntimeProfileRepairPlan.ShouldNotBeNull();
            repairPlan.Gate.ShouldBe("R1");
            repairPlan.State.ShouldBe("blocked");
            repairPlan.TargetTemplateId.ShouldBe(InfraAgentRuntimeProfileTemplates.AnthropicOfficialClaudeSonnet4);
            repairPlan.TargetProtocol.ShouldBe(InfraAgentRuntimeProtocols.Anthropic);
            repairPlan.TargetModel.ShouldBe("claude-sonnet-4-20250514");
            repairPlan.CurrentProfile.ShouldNotBeNull().Name.ShouldBe("OpenRouter DeepSeek");
            repairPlan.NextActions.ShouldContain(x => x.Contains("cc-switch", StringComparison.Ordinal));
            var nextCyclePlan = diagnostics.NextCyclePlan.ShouldNotBeNull();
            nextCyclePlan.Cycle.ShouldBe("official-sdk-provider-closure");
            nextCyclePlan.State.ShouldBe("profile-blocked");
            nextCyclePlan.Items.Single(x => x.Code == "N1").Status.ShouldBe("blocked");
            nextCyclePlan.Items.Single(x => x.Code == "N2").BlockedBy.ShouldBe("R1");
            nextCyclePlan.StopConditions.ShouldContain(x => x.Contains("N1-N5", StringComparison.Ordinal));
            var debugCommands = diagnostics.DebugCommands.ShouldNotBeNull();
            debugCommands.Single(x => x.Code == "managed-runtime-capacity").Status.ShouldBe("blocked");
            debugCommands.Single(x => x.Code == "managed-runtime-capacity").Command.ShouldContain("smoke-cds-agent-managed-runtime-capacity.sh");
            debugCommands.Single(x => x.Code == "managed-runtime-fact-source").Status.ShouldBe("blocked");
            debugCommands.Single(x => x.Code == "managed-runtime-fact-source").Command.ShouldContain("doc/design.cds.agent.managed-runtime-fact-source.md");
            debugCommands.Single(x => x.Code == "runtime-pool-evidence").Status.ShouldBe("blocked");
            debugCommands.Single(x => x.Code == "runtime-pool-evidence").Command.ShouldContain("collect-cds-agent-runtime-pool-evidence.sh");
            debugCommands.Single(x => x.Code == "branch-isolation-dry-run").BlockedBy.ShouldBe("R0");
            var branchApply = debugCommands.Single(x => x.Code == "branch-isolation-apply-confirmed");
            branchApply.BlockedBy.ShouldBe("R0 approval");
            branchApply.Command.ShouldContain("SMOKE_CDS_AGENT_BRANCH_ISOLATION_CONFIRM_PROFILE_ID=claude-agent-sdk-runtime-v2-prd-agent");
            debugCommands.Single(x => x.Code == "remote-host-prepare").BlockedBy.ShouldBe("R0");
            debugCommands.Single(x => x.Code == "remote-host-prepare").Command.ShouldContain("run-cds-agent-remote-host-pool-with-evidence.sh");
            debugCommands.Single(x => x.Code == "official-sdk-boundary").Command.ShouldBe("bash scripts/smoke-cds-agent-official-sdk-boundary.sh");
            debugCommands.Single(x => x.Code == "r1-apply").BlockedBy.ShouldBe("CDS-managed provider-switch profile/secret");
            debugCommands.Single(x => x.Code == "provider-cycle").Status.ShouldBe("blocked");
            debugCommands.Single(x => x.Code == "provider-cycle").BlockedBy.ShouldBe("R1");
            var executionPanel = diagnostics.ExecutionPanel.ShouldNotBeNull();
            executionPanel.Status.ShouldBe("runtime-pool-blocked");
            executionPanel.CommercialComplete.ShouldBeFalse();
            executionPanel.CurrentBlockingGate.ShouldBe("R0");
            executionPanel.BlockingReason.ShouldContain("CDS_MANAGED_RUNTIME_CAPACITY=missing");
            executionPanel.BlockingReason.ShouldContain("instanceCount=1 healthyCount=1 officialInstances=0");
            executionPanel.DeploymentAdvice.ShouldContain("CDS_MANAGED_RUNTIME_CAPACITY");
            executionPanel.NextCommand.ShouldContain("doc/design.cds.agent.managed-runtime-fact-source.md");
            executionPanel.NextCommand.ShouldContain("smoke-cds-agent-managed-runtime-capacity.sh");
            executionPanel.NextCommandCode.ShouldBe("managed-runtime-capacity");
            executionPanel.NextCommandSafety.ShouldContain("read-only");
            executionPanel.Runbook.Select(x => x.Code).ShouldBe(new[]
            {
                "R0-evidence",
                "R0-branch-clean-dry-run",
                "R0-branch-clean-apply",
                "R0-shared-runtime-pool",
                "R1-profile",
                "S1-S3-provider-cycle"
            });
            var applyRunbook = executionPanel.Runbook.Single(x => x.CommandCode == "branch-isolation-apply-confirmed");
            applyRunbook.Safety.ShouldContain("destructive");
            applyRunbook.ApplyManifest.ShouldNotBeNull().Safety.ShouldBe("destructive_remote_delete_build_profile");
            applyRunbook.ApplyManifest.Method.ShouldBe("DELETE");
            applyRunbook.ApplyManifest.Endpoint.ShouldBe("<configure-CDS_AGENT_SMOKE_CDS_HOST>/api/build-profiles/claude-agent-sdk-runtime-v2-prd-agent");
            applyRunbook.ApplyManifest.Preconditions.Single(x => x.Code == "unique_candidate_profile").Passed.ShouldBeFalse();
            applyRunbook.ApplyManifest.ExpectedPostCheck.ShouldContain("smoke-cds-agent-branch-isolation.sh");
            applyRunbook.ApplyManifest.RequiredEnv.ShouldContain("CDS_HOST");
            applyRunbook.ApplyManifest.LocalPreflightCommand.ShouldNotBeNull()
                .ShouldNotContain("CDS_AGENT_SMOKE_CDS_HOST");
            var managedRuntimeRunbook = executionPanel.Runbook.Single(x => x.CommandCode == "managed-runtime-capacity");
            managedRuntimeRunbook.ApplyManifest.ShouldBeNull();
            managedRuntimeRunbook.Safety.ShouldContain("no SSH");
            executionPanel.Runbook.Single(x => x.Code == "R0-branch-clean-apply").BlockedBy.ShouldBe("explicit profile deletion approval");
            executionPanel.GateCounts["pass"].ShouldBe(2);
            executionPanel.GateCounts["pending"].ShouldBe(5);
            executionPanel.StepIndex.ShouldBe(1);
            executionPanel.StepTotal.ShouldBe(6);
            executionPanel.PassedSteps.ShouldBe(0);
            executionPanel.PendingSteps.ShouldBe(6);
            executionPanel.CurrentStep.ShouldNotBeNull().Code.ShouldBe("N1");
            executionPanel.Timeline.Count.ShouldBe(6);
            executionPanel.TaskBoard.Count.ShouldBe(12);
            executionPanel.TaskBoard.Single(x => x.Code == "A0").Status.ShouldBe("done");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.2").Status.ShouldBe("done");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.3").Status.ShouldBe("done_minimal");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.4").Status.ShouldBe("done");
            executionPanel.TaskBoard.Single(x => x.Code == "R0V").Status.ShouldBe("done_blocked");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.5").Status.ShouldBe("done_minimal");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.6").Status.ShouldBe("done_minimal");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.6").NextAction.ShouldContain("live container apply evidence");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.7").Status.ShouldBe("active");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.7").NextAction.ShouldContain("official SDK runtime");
            executionPanel.NextStepEta.ShouldContain("R0.7");
            executionPanel.TimeSinkAdvice.ShouldContain("SSH/image/env");
            var nextActions = diagnostics.NextActions.ShouldNotBeNull();
            nextActions.ShouldContain("为 Claude Agent SDK 路径选择 Claude/Anthropic 兼容 runtime profile，或将该任务改走普通 OpenAI-compatible gateway");
        }
        finally
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, previous);
        }
    }

    [Fact]
    public async Task RuntimeStatus_ShouldExposeCommercialReadinessLedger()
    {
        var previous = Environment.GetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar);
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        var profiles = new Mock<IInfraAgentRuntimeProfileService>();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                true,
                1,
                1,
                new[]
                {
                    new SidecarInstanceDiagnostics(
                        "sidecar-1",
                        "http://sidecar",
                        "test",
                        Array.Empty<string>(),
                        true,
                        true,
                        200,
                        true,
                        true,
                        false,
                        true,
                        InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk,
                        null,
                        null,
                        LoopOwner: InfraAgentRuntimeAdapterDefaults.OfficialClaudeAgentSdk,
                        SdkLoopEnabled: true)
                },
                NextActions: Array.Empty<string>()));
        profiles
            .Setup(x => x.ListAsync("user-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new List<InfraAgentRuntimeProfileView>
            {
                new(
                    "profile-1",
                    "OpenRouter DeepSeek",
                    InfraAgentRuntimes.ClaudeSdk,
                    InfraAgentRuntimeProtocols.OpenAiCompatible,
                    "https://openrouter.ai/api/v1",
                    "deepseek/deepseek-v4-pro",
                    2,
                    4096,
                    900,
                    InfraAgentRuntimeNetworkPolicies.Restricted,
                    30,
                    true,
                    true,
                    DateTime.UtcNow,
                    DateTime.UtcNow)
            });
        try
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, null);
            var controller = BuildController(service.Object, "user-1", router.Object, runtimeProfiles: profiles.Object);

            var result = await controller.RuntimeStatus(refreshDiscovery: false, CancellationToken.None);

            var objectResult = result.ShouldBeOfType<OkObjectResult>();
            var response = objectResult.Value.ShouldBeOfType<ApiResponse<object>>();
            var data = response.Data.ShouldNotBeNull();
            var diagnosticsProperty = data.GetType().GetProperty("diagnostics").ShouldNotBeNull();
            var diagnostics = diagnosticsProperty.GetValue(data).ShouldBeOfType<SidecarPoolDiagnostics>();
            var readiness = diagnostics.CommercialReadiness.ShouldNotBeNull();
            readiness.Overall.ShouldBe("profile-blocked");
            readiness.Gates.Single(x => x.Code == "R0").Status.ShouldBe("pass");
            readiness.Gates.Single(x => x.Code == "A0").Status.ShouldBe("pass");
            readiness.Gates.Single(x => x.Code == "T1").Status.ShouldBe("pass");
            var r1Gate = readiness.Gates.Single(x => x.Code == "R1");
            r1Gate.Status.ShouldBe("pending");
            r1Gate.ReasonCode.ShouldBe("openai-compatible-non-claude-model");
            readiness.Gates.Single(x => x.Code == "S1").ReasonCode.ShouldBe("openai-compatible-non-claude-model");
            readiness.Gates.Single(x => x.Code == "S2").ReasonCode.ShouldBe("openai-compatible-non-claude-model");
            readiness.Gates.Single(x => x.Code == "S3").ReasonCode.ShouldBe("openai-compatible-non-claude-model");
            readiness.Pending.ShouldContain(x => x.StartsWith("R1:", StringComparison.Ordinal));
            var repairPlan = diagnostics.RuntimeProfileRepairPlan.ShouldNotBeNull();
            repairPlan.State.ShouldBe("blocked");
            repairPlan.TargetBaseUrl.ShouldBe("https://api.anthropic.com");
            var nextCyclePlan = diagnostics.NextCyclePlan.ShouldNotBeNull();
            nextCyclePlan.Items.Select(x => x.Code).ShouldBe(new[] { "N1", "N2", "N3", "N4", "N5", "N6" });
            nextCyclePlan.Items.Single(x => x.Code == "N6").Status.ShouldBe("ready-to-run");
            nextCyclePlan.Items.Single(x => x.Code == "N6").NextActions.ShouldNotBeNull()
                .ShouldContain("bash scripts/smoke-cds-agent-non-code-compatibility.sh");
            var debugCommands = diagnostics.DebugCommands.ShouldNotBeNull();
            debugCommands.Single(x => x.Code == "runtime-pool-evidence").Status.ShouldBe("pass");
            debugCommands.Select(x => x.Code).ShouldContain("doctor");
            debugCommands.Select(x => x.Code).ShouldContain("official-sdk-boundary");
            debugCommands.Single(x => x.Code == "non-code-compat").Command.ShouldBe("bash scripts/smoke-cds-agent-non-code-compatibility.sh");
            var executionPanel = diagnostics.ExecutionPanel.ShouldNotBeNull();
            executionPanel.Status.ShouldBe("profile-blocked");
            executionPanel.CommercialComplete.ShouldBeFalse();
            executionPanel.CurrentBlockingGate.ShouldBe("R1");
            executionPanel.BlockingReason.ShouldContain("Anthropic-compatible Messages endpoint");
            executionPanel.DeploymentAdvice.ShouldContain("不要靠重新部署解决 R1");
            executionPanel.NextCommand.ShouldBe("CDS_HOST=<configure-CDS_AGENT_SMOKE_CDS_HOST> bash scripts/smoke-cds-agent-r1-profile-repair.sh");
            executionPanel.NextCommandCode.ShouldBe("r1-dry-run");
            executionPanel.NextCommandSafety.ShouldContain("read-only");
            executionPanel.Runbook.Single(x => x.Code == "R1-profile").Status.ShouldBe("active");
            executionPanel.Runbook.Single(x => x.Code == "S1-S3-provider-cycle").BlockedBy.ShouldBe("R1");
            executionPanel.GateCounts["pass"].ShouldBe(3);
            executionPanel.GateCounts["pending"].ShouldBe(4);
            executionPanel.StepIndex.ShouldBe(1);
            executionPanel.StepTotal.ShouldBe(6);
            executionPanel.PassedSteps.ShouldBe(0);
            executionPanel.PendingSteps.ShouldBe(6);
            executionPanel.CurrentStep.ShouldNotBeNull().Code.ShouldBe("N1");
            executionPanel.Timeline.Select(x => x.Code).ShouldContain("N6");
        }
        finally
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, previous);
        }
    }

    [Fact]
    public async Task RuntimeStatus_ShouldTreatCdsManagedRuntimeMissingAnthropicKeyAsR1Blocker()
    {
        var previous = Environment.GetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar);
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        var profiles = new Mock<IInfraAgentRuntimeProfileService>();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                true,
                1,
                0,
                new[]
                {
                    new SidecarInstanceDiagnostics(
                        "cds-pairing:conn:shared-sidecar-pool-mp4anabh-main",
                        "http://runtime",
                        "cds-pairing",
                        Array.Empty<string>(),
                        true,
                        false,
                        503,
                        false,
                        false,
                        true,
                        true,
                        null,
                        null,
                        "{\"ready\":false,\"anthropicKey\":false,\"sidecarToken\":true}",
                        ReadyzBlockers: new[] { "缺少 ANTHROPIC_API_KEY" })
                },
                NextActions: new[] { "使用 Anthropic 官方模板创建默认 runtime profile，并填入有效 API key。" }));
        profiles
            .Setup(x => x.ListAsync("user-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new List<InfraAgentRuntimeProfileView>
            {
                new(
                    "profile-1",
                    "OpenRouter DeepSeek",
                    InfraAgentRuntimes.ClaudeSdk,
                    InfraAgentRuntimeProtocols.OpenAiCompatible,
                    "https://openrouter.ai/api/v1",
                    "deepseek/deepseek-v4-pro",
                    2,
                    4096,
                    900,
                    InfraAgentRuntimeNetworkPolicies.Restricted,
                    30,
                    true,
                    true,
                    DateTime.UtcNow,
                    DateTime.UtcNow)
            });
        try
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, null);
            var controller = BuildController(service.Object, "user-1", router.Object, runtimeProfiles: profiles.Object);

            var result = await controller.RuntimeStatus(refreshDiscovery: false, CancellationToken.None);

            var objectResult = result.ShouldBeOfType<OkObjectResult>();
            var response = objectResult.Value.ShouldBeOfType<ApiResponse<object>>();
            var data = response.Data.ShouldNotBeNull();
            var diagnosticsProperty = data.GetType().GetProperty("diagnostics").ShouldNotBeNull();
            var diagnostics = diagnosticsProperty.GetValue(data).ShouldBeOfType<SidecarPoolDiagnostics>();
            var readiness = diagnostics.CommercialReadiness.ShouldNotBeNull();
            readiness.Gates.Single(x => x.Code == "R0").Status.ShouldBe("pass");
            readiness.Gates.Single(x => x.Code == "R1").Status.ShouldBe("pending");
            readiness.Overall.ShouldBe("profile-blocked");
            var executionPanel = diagnostics.ExecutionPanel.ShouldNotBeNull();
            executionPanel.CurrentBlockingGate.ShouldBe("R1");
            executionPanel.NextCommandCode.ShouldBe("r1-dry-run");
            executionPanel.TaskBoard.Single(x => x.Code == "R0.7").Status.ShouldBe("done");
            executionPanel.TaskBoard.Single(x => x.Code == "R1").Status.ShouldBe("active");
        }
        finally
        {
            Environment.SetEnvironmentVariable(InfraAgentRuntimeAdapterDefaults.RuntimeAdapterEnvVar, previous);
        }
    }

    [Fact]
    public async Task RuntimeStatus_ShouldUseConfiguredRemoteSmokeHostInDebugCommands()
    {
        var service = new Mock<IInfraAgentSessionService>();
        var router = new Mock<IClaudeSidecarRouter>();
        var configuration = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["CdsAgent:SmokeCdsHost"] = "https://cds.example.test/"
            })
            .Build();
        router
            .Setup(x => x.GetDiagnosticsAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new SidecarPoolDiagnostics(
                false,
                0,
                0,
                Array.Empty<SidecarInstanceDiagnostics>()));
        var controller = BuildController(service.Object, "user-1", router.Object, configuration: configuration);

        var result = await controller.RuntimeStatus(refreshDiscovery: false, CancellationToken.None);

        var objectResult = result.ShouldBeOfType<OkObjectResult>();
        var response = objectResult.Value.ShouldBeOfType<ApiResponse<object>>();
        var data = response.Data.ShouldNotBeNull();
        var diagnosticsProperty = data.GetType().GetProperty("diagnostics").ShouldNotBeNull();
        var diagnostics = diagnosticsProperty.GetValue(data).ShouldBeOfType<SidecarPoolDiagnostics>();
        var debugCommands = diagnostics.DebugCommands.ShouldNotBeNull();
        debugCommands.Single(x => x.Code == "runtime-pool-evidence").Command
            .ShouldBe("CDS_HOST=https://cds.example.test CDS_AGENT_RUNTIME_POOL_RUN_GOAL_AUDIT=0 CDS_AGENT_RUNTIME_POOL_UPDATE_STATUS_DOC=1 bash scripts/collect-cds-agent-runtime-pool-evidence.sh");
        debugCommands.Single(x => x.Code == "doctor").Command
            .ShouldBe("CDS_HOST=https://cds.example.test bash scripts/doctor-cds-agent-runtime.sh");
        debugCommands.Single(x => x.Code == "branch-isolation-apply-confirmed").Command
            .ShouldContain("CDS_HOST=https://cds.example.test SMOKE_CDS_AGENT_BRANCH_ISOLATION_APPLY=1 SMOKE_CDS_AGENT_BRANCH_ISOLATION_CONFIRM_PROFILE_ID=claude-agent-sdk-runtime-v2-prd-agent");
        debugCommands.Single(x => x.Code == "r1-apply").Command
            .ShouldStartWith("CDS_HOST=https://cds.example.test SMOKE_CDS_AGENT_ANTHROPIC_API_KEY=");
        diagnostics.ExecutionPanel.ShouldNotBeNull().NextCommand
            .ShouldBe("sed -n '70,130p' doc/design.cds.agent.managed-runtime-fact-source.md && bash scripts/smoke-cds-agent-managed-runtime-capacity.sh");
    }

    private static InfraAgentSessionsController BuildController(
        IInfraAgentSessionService service,
        string userId,
        IClaudeSidecarRouter? sidecarRouter = null,
        IDynamicSidecarRegistry? sidecarRegistry = null,
        IInfraAgentRuntimeAdapter? runtimeAdapter = null,
        IInfraAgentRuntimeProfileService? runtimeProfiles = null,
        IConfiguration? configuration = null)
    {
        var claims = new List<Claim>
        {
            new("sub", userId)
        };
        var identity = new ClaimsIdentity(claims, "test");
        var principal = new ClaimsPrincipal(identity);

        return new InfraAgentSessionsController(service, sidecarRouter, sidecarRegistry, runtimeAdapter, runtimeProfiles, configuration)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = principal
                }
            }
        };
    }

    private static InfraAgentSessionView BuildSessionView(string id, string userId)
    {
        var now = DateTime.UtcNow;
        return new InfraAgentSessionView(
            id,
            userId,
            "conn-1",
            "cds",
            "shared-service",
            null,
            null,
            null,
            "infra-agent-session-test",
            InfraAgentRuntimes.ClaudeSdk,
            null,
            null,
            null,
            null,
            null,
            null,
            2,
            4096,
            900,
            InfraAgentRuntimeNetworkPolicies.Restricted,
            30,
            "confirm-dangerous",
            null,
            "测试会话",
            InfraAgentSessionStatuses.Idle,
            false,
            false,
            null,
            null,
            null,
            now,
            now,
            null,
            null);
    }
}
