using System.Text.Json.Nodes;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Infrastructure.Services.InfraConnections;
using System.Security.Claims;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using ProjectScope = PrdAgent.Infrastructure.Services.InfraConnections.InfraConnectionService.ProjectScope;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentSessionServiceRecycleTests
{
    private const string Prefix = "InfraConnections:CodeProjects:map:";

    private static IConfiguration ProjectConfiguration()
    {
        var cfg = new ConfigurationBuilder().AddInMemoryCollection().Build();
        cfg[Prefix + "DeveloperUserId"] = "person";
        cfg[Prefix + "CodeProjectId"] = "map";
        cfg[Prefix + "Name"] = "Dedicated";
        cfg[Prefix + "ProjectId"] = "dedicated";
        cfg[Prefix + "Origin"] = "https://cds.example.org";
        cfg[Prefix + "WorkerUrl"] = "https://worker.example.org";
        cfg[Prefix + "PreviewUrl"] = "https://preview.example.org";
        cfg[Prefix + "GitRepository"] = "org/repo";
        cfg[Prefix + "GitRef"] = "codex/dev";
        cfg[Prefix + "RuntimeProfileId"] = "code";
        cfg[Prefix + "PoolBranchId"] = "dedicated-cds-managed-runtime";
        cfg[Prefix + "PoolProfileId"] = "worker";
        return cfg;
    }

    [Fact]
    public void EncryptedPermissionStaysBoundToOriginalServiceAndRevocationPreservesBothTokens()
    {
        var cfg = ProjectConfiguration();
        var dp = new EphemeralDataProtectionProvider();
        var id = ProjectScope.ForUser(cfg, "person").Single().Id;
        var connection = new InfraConnection { Id = id, CreatedByUserId = "person", ProjectId = "dedicated",
            LongTokenEncrypted = dp.CreateProtector("InfraConnection.LongToken.v1").CreateProtector(id)
                .Protect("""{"Cds":"cluster","Worker":"editor"}""") };
        var service = new InfraConnectionService(null!, dp, null!, null!, cfg, null!, null!);
        Assert.Null(service.ReadPoolGrant(connection));
        var key = "cdsp_example_" + new string('a', 32);
        connection.LongTokenEncrypted = service.ProtectPoolGrant(connection, key)!;
        Assert.DoesNotContain(key, connection.LongTokenEncrypted);
        Assert.Equal(key, service.ReadPoolGrant(connection));
        cfg[Prefix + "PoolProfileId"] = "another";
        Assert.Null(service.ReadPoolGrant(connection));
        cfg[Prefix + "PoolProfileId"] = "worker";
        connection.LongTokenEncrypted = service.ProtectPoolGrant(connection, null)!;
        Assert.Null(service.ReadPoolGrant(connection));
        Assert.Equal("cluster", service.ReadProjectToken(connection, false));
        Assert.Equal("editor", service.ReadProjectToken(connection, true));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, true)]
    public async Task PoolPermissionRejectsNonAdminsAndSyntheticSessions(bool admin, bool synthetic)
    {
        var sessions = new Mock<IInfraAgentSessionService>(MockBehavior.Strict);
        var permissions = new Mock<IAdminPermissionService>();
        permissions.Setup(x => x.GetEffectivePermissionsAsync("person", false, default))
            .ReturnsAsync(admin ? new[] { "super" } : Array.Empty<string>());
        var identity = new ClaimsIdentity(new Claim[] { new("sub", "person"), new("clientType", "admin"),
            new("sessionKey", "local-test") }, "test");
        if (synthetic) identity.AddClaim(new Claim("authType", "synthetic-test"));
        var controller = new InfraAgentSessionsController(sessions.Object)
        {
            ControllerContext = new() { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(identity) } }
        };
        Assert.IsType<ForbidResult>(await controller.GrantPoolAccess("session", new() { DeploymentKey = "fake" }, permissions.Object, default));
        Assert.IsType<ForbidResult>(await controller.RemovePoolAccess("session", permissions.Object, default));
        sessions.VerifyNoOtherCalls();
    }

    [Fact]
    public void TargetRequiresUniqueOwnerAndExplicitScopedDeployCredential()
    {
        var cfg = ProjectConfiguration();
        var session = new InfraAgentSession { UserId = "person", CdsProjectId = "dedicated",
            ConnectionId = ProjectScope.ForUser(cfg, "person").Single().Id };
        var key = "cdsp_example_" + new string('a', 32);
        cfg[ProjectScope.Legacy + "PoolDeployKey"] = key;
        void Invalid() => Assert.Throws<InfraAgentSessionException>(() => InfraAgentSessionService.RecycleTarget(cfg, session));
        Invalid();
        Assert.Equal("worker", InfraAgentSessionService.RecycleTarget(cfg, session, key).Profile);
        Assert.Throws<InfraAgentSessionException>(() => InfraAgentSessionService.RecycleTarget(cfg, session, "cdsg_" + new string('a', 32)));
        Assert.Throws<InfraAgentSessionException>(() => InfraAgentSessionService.RecycleTarget(cfg, session, key + "\n"));
        cfg[Prefix + "PoolDeployKey"] = "cdsg_" + new string('a', 32);
        Invalid();
        cfg[Prefix + "PoolDeployKey"] = key;
        Assert.Equal("https://cds.example.org/api/branches/dedicated-cds-managed-runtime",
            InfraAgentSessionService.RecycleTarget(cfg, session).Branch.AbsoluteUri);
        session.UserId = "other";
        Invalid();
        Assert.Throws<InfraAgentSessionException>(() => InfraAgentSessionService.RecycleTarget(cfg, session, key));
        session.UserId = "person";
        cfg[Prefix + "PoolProfileId"] = "../shared";
        Invalid();
        cfg[Prefix + "PoolProfileId"] = "worker";
        cfg["InfraConnections:CodeProjects:second:ProjectId"] = session.CdsProjectId;
        Invalid();
    }

    [Theory]
    [InlineData("branch", "projectId", "\"shared\"")]
    [InlineData("branch", "id", "\"other\"")]
    [InlineData("branch", "branch", "\"main\"")]
    [InlineData("branch", "githubCommitSha", "\"abcd\"")]
    [InlineData("branch", "previewDeployment", "{\"status\":\"building\"}")]
    [InlineData("services", "other", "{}")]
    [InlineData("worker", "status", "\"starting\"")]
    [InlineData("worker", "profileId", "\"other\"")]
    [InlineData("worker", "pendingRuntime", "{}")]
    [InlineData("worker", "retainedRuntimes", "[{}]")]
    [InlineData("worker", "servingRuntime", "{\"containerId\":\"previous\"}")]
    [InlineData("worker", "containerId", "null")]
    public void ARunningBranchAloneDoesNotProveRetirement(string where, string field, string value)
    {
        var worker = new JsonObject { ["containerId"] = new string('a', 64), ["profileId"] = "worker", ["status"] = "running" };
        var services = new JsonObject { ["worker"] = worker };
        var branch = new JsonObject { ["projectId"] = "pool", ["id"] = "branch", ["services"] = services,
            ["branch"] = "cds-managed-runtime", ["githubCommitSha"] = "cds-managed-runtime", ["status"] = "running" };
        var root = new JsonObject { ["branch"] = branch };
        string Inspect() => InfraAgentSessionService.PoolContainer(root.ToJsonString(), "pool", "branch", "worker");
        Assert.Equal("aaaaaaaaaaaa", Inspect());
        var target = where switch { "branch" => branch, "services" => services, _ => worker };
        target[field] = JsonNode.Parse(value);
        Assert.Throws<InfraAgentSessionException>(() => Inspect());
    }

    [Fact]
    public void OnlyAnUnissuedReservationAfterQueueTimeoutMayBeCheckedAgainstTheOriginalWorker()
    {
        const string id = "dr_abcdef012345abcdef012345";
        var container = new string('a', 64);
        var pending = new JsonObject { ["containerName"] = "worker-r-" + new string('b', 32),
            ["networkName"] = "next", ["hostPort"] = 30802, ["creationIssued"] = null, ["containerId"] = null,
            ["runtimeKind"] = null, ["staticWeb"] = null };
        var service = new JsonObject { ["containerName"] = "worker", ["containerId"] = container, ["profileId"] = "worker",
            ["status"] = "error", ["errorMessage"] = "部署阶段等待超时，旧服务保持可用", ["pendingRuntime"] = pending,
            ["servingRuntime"] = new JsonObject { ["containerName"] = "worker", ["containerId"] = container } };
        var deployment = new JsonObject { ["id"] = id, ["status"] = "failed" };
        var branch = new JsonObject { ["projectId"] = "pool", ["id"] = "test", ["branch"] = "cds-managed-runtime",
            ["githubCommitSha"] = "cds-managed-runtime", ["status"] = "error", ["previewDeployment"] = deployment,
            ["lastDeploymentRunId"] = id, ["replacementNetwork"] = "next", ["services"] = new JsonObject { ["worker"] = service } };
        var root = new JsonObject { ["branch"] = branch };
        var record = new InfraProjectRecovery { Previous = container[..12], DeploymentRunId = id };
        InfraAgentSessionService.PoolState Read() => InfraAgentSessionService.ReadPool(root.ToJsonString(), "pool", "test", "worker", record);
        void Blocked() => Assert.Throws<InfraAgentSessionException>(() => Read());
        Assert.True(Read().QueueTimedOut);
        record.DeploymentRunId = null;
        Assert.True(Read().StoppedBeforeReplacement);
        Assert.Equal(container[..12], InfraAgentSessionService.PoolContainer(root.ToJsonString(), "pool", "test", "worker"));
        foreach (var key in new[] { "containerName", "networkName", "creationIssued", "containerId", "runtimeKind", "staticWeb" })
        {
            var saved = pending[key];
            pending.Remove(key);
            Blocked();
            pending[key] = saved;
        }
        pending["creationIssued"] = true;
        Blocked();
        pending["creationIssued"] = false;
        pending["containerId"] = new string('c', 64);
        Blocked();
        pending["containerId"] = null;
        Assert.True(Read().QueueTimedOut);
        branch["replacementNetwork"] = "another";
        Blocked();
        branch["replacementNetwork"] = "next";
        deployment["status"] = "starting";
        Blocked();
        deployment["status"] = "running";
        branch["status"] = "running";
        service["status"] = "running";
        Blocked();
        deployment["status"] = "failed";
        service.Remove("errorMessage");
        Blocked();
    }

    [Fact]
    public void ReceiptIsNotEvidenceOfRunningOrRestoredDraft()
    {
        const string id = "dr_abcdef012345abcdef012345";
        var receipt = "event: deployment-run\ndata: {\"runId\":\"" + id + "\"}";
        Assert.Equal(id, InfraAgentSessionService.AcceptedDeployment(receipt));
        Assert.False(InfraAgentSessionService.RecycleCompleted(receipt));
        Assert.Null(InfraAgentSessionService.AcceptedDeployment(receipt.Replace("deployment-run", "log")));
        Assert.Null(InfraAgentSessionService.AcceptedDeployment(receipt.Replace(id, "wrong")));
        var worker = new JsonObject { ["profileId"] = "worker", ["status"] = "running", ["containerId"] = new string('a', 64) };
        var deployment = new JsonObject { ["id"] = id, ["status"] = "building" };
        var branch = new JsonObject { ["projectId"] = "pool", ["id"] = "test", ["branch"] = "cds-managed-runtime",
            ["githubCommitSha"] = "cds-managed-runtime", ["status"] = "running", ["previewDeployment"] = deployment,
            ["lastDeploymentRunId"] = id, ["services"] = new JsonObject { ["worker"] = worker } };
        var root = new JsonObject { ["branch"] = branch };
        var record = new InfraProjectRecovery { Previous = "aaaaaaaaaaaa", DeploymentRunId = id };
        InfraAgentSessionService.PoolState Read() => InfraAgentSessionService.ReadPool(root.ToJsonString(), "pool", "test", "worker", record);
        Assert.Equal("project_recycle_pending", Assert.Throws<InfraAgentSessionException>(() => Read()).ErrorCode);
        deployment["status"] = "failed";
        Assert.True(Read().StoppedBeforeReplacement);
        Assert.False(Read().QueueTimedOut);
        branch["status"] = "error";
        worker["status"] = "error";
        worker["errorMessage"] = "部署阶段等待超时，旧服务保持可用";
        worker["servingRuntime"] = new JsonObject { ["containerId"] = new string('a', 64) };
        Assert.True(Read().QueueTimedOut);
        // 旧版创建的记录没有回执，也要核对当前服务和最后一笔部署。
        record.DeploymentRunId = null;
        Assert.True(Read().StoppedBeforeReplacement);
        branch["lastDeploymentRunId"] = "dr_111111111111111111111111";
        Assert.Throws<InfraAgentSessionException>(() => Read());
        branch["lastDeploymentRunId"] = id;
        record.DeploymentRunId = id;
        branch["status"] = "running";
        worker["status"] = "running";
        worker.Remove("servingRuntime");
        worker.Remove("errorMessage");
        worker["pendingRuntime"] = new JsonObject();
        Assert.Throws<InfraAgentSessionException>(() => Read());
        worker.Remove("pendingRuntime");
        deployment["id"] = "unrelated";
        Assert.Throws<InfraAgentSessionException>(() => Read());
        deployment["id"] = id;
        deployment["status"] = "running";
        worker["containerId"] = new string('b', 64);
        Assert.Equal("bbbbbbbbbbbb", Read().Container);
    }

    [Fact]
    public void ProjectReceiptRetainsOnlySafeTraceIdsAndNeverRetriesAnExplicitReply()
    {
        using var response = new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest);
        response.Headers.Add("CF-Ray", "a6cff3433b767588-SEA");
        var edge = InfraAgentSessionService.ProjectReceipt.Observe(response, "");
        Assert.True(edge.Missing);
        Assert.Equal("a6cff3433b767588-SEA", edge.EdgeId);
        response.Headers.Add("X-CDS-Request-Id", "01d344ad");
        var received = InfraAgentSessionService.ProjectReceipt.Observe(response, "");
        Assert.False(received.Missing);
        Assert.Equal("01d344ad", received.RequestId);
        response.Headers.Remove("X-CDS-Request-Id");
        response.Headers.Add("X-CDS-Request-Id", "unexpected-value");
        var invalid = InfraAgentSessionService.ProjectReceipt.Observe(response, "");
        Assert.False(invalid.Missing);
        Assert.Null(invalid.RequestId);
    }

    [Fact]
    public void EmptyBadRequestOnlyKeepsCheckingAnAcceptedUnfinishedRecycle()
    {
        var record = new InfraProjectRecovery { DeploymentRunId = "dr_0123456789abcdef01234567" };
        static string Code(int status, string raw, bool deploy, InfraProjectRecovery? recovery, string? marker = null)
        {
            using var response = new HttpResponseMessage((System.Net.HttpStatusCode)status);
            if (marker == "Content-Type") response.Content = new StringContent(raw, System.Text.Encoding.UTF8, "application/json");
            else if (marker != null) response.Headers.TryAddWithoutValidation(marker, "1");
            var receipt = InfraAgentSessionService.ProjectReceipt.Observe(response, raw);
            var error = Assert.Throws<InfraAgentSessionException>(() =>
                InfraAgentSessionService.CheckPoolRejection(status, receipt, deploy, recovery));
            Assert.Equal(status, error.UpstreamStatus);
            return error.ErrorCode;
        }

        Assert.Equal("project_recycle_pending", Code(400, "", false, record));
        Assert.Equal("dr_0123456789abcdef01234567", record.DeploymentRunId);
        Assert.Null(record.Current);
        Assert.Equal("project_pool_rejected", Code(400, "{}", false, record));
        Assert.Equal("project_pool_rejected", Code(400, "", true, record));
        Assert.Equal("project_pool_no_response", Code(400, "", false, null));
        foreach (var marker in new[] { "Content-Type", "X-CDS-Request-Id", "Retry-After", "WWW-Authenticate", "Location" })
            Assert.Equal("project_pool_rejected", Code(400, "", false, record, marker));
        Assert.Equal("project_pool_rejected", Code(400, "", false, new InfraProjectRecovery { DeploymentRunId = "invalid" }));
        Assert.Equal("project_pool_rejected", Code(400, "", false, new InfraProjectRecovery()));
        foreach (var status in new[] { 401, 403, 404, 409, 422, 429 })
            Assert.Equal("project_pool_rejected", Code(status, "", false, record));

        record.Current = "bbbbbbbbbbbb";
        Assert.Equal("project_pool_rejected", Code(400, "", false, record));
    }

    [Fact]
    public void NewWorkerMustProveOriginalUncommittedDraftAndMountedVolume()
    {
        const string old = "aaaaaaaaaaaa", next = "bbbbbbbbbbbb";
        var previous = new InfraProjectRecovery { Previous = old, Worker = old, Revision = "same" };
        void Verify(string container = next, string worker = next, bool volume = true, bool busy = false,
            string state = "completed", string revision = "same", int files = 1) =>
            InfraAgentSessionService.CheckPoolDraft(container, worker, volume, busy, state, "same", revision, files, previous);
        Verify();
        Assert.Throws<InfraAgentSessionException>(() => Verify(container: old, worker: old));
        Assert.Throws<InfraAgentSessionException>(() => Verify(worker: old));
        Assert.Throws<InfraAgentSessionException>(() => Verify(volume: false));
        Assert.Throws<InfraAgentSessionException>(() => Verify(busy: true));
        Assert.Throws<InfraAgentSessionException>(() => Verify(state: "running"));
        Assert.Throws<InfraAgentSessionException>(() => Verify(revision: "changed"));
        Assert.Throws<InfraAgentSessionException>(() => Verify(files: 0));
        previous.Worker = "aaaaaaaaaaaaaaaa";
        Assert.Throws<InfraAgentSessionException>(() => Verify(worker: previous.Worker));
    }

    [Theory]
    [InlineData("event: complete\ndata: {\"ok\":true}\n\n", true)]
    [InlineData("event: complete\ndata: {\"ok\":false}\n\n", false)]
    [InlineData("event: error\ndata: {\"ok\":true}\n\n", false)]
    [InlineData("event: log\ndata: {\"ok\":true}\n\n", false)]
    [InlineData("{}", false)]
    public void DeploymentRequiresTerminalSuccess(string response, bool confirmed)
    {
        Assert.Equal(confirmed, InfraAgentSessionService.RecycleCompleted("event: log\ndata: {}\n\n" + response));
    }

    [Fact]
    public void StopCannotOverrideActiveReviewOrRecycle()
    {
        var filter = InfraAgentSessionService.BuildCdsStopTransitionFilter(new InfraAgentSession(), "person", "id", DateTime.UtcNow);
        var rendered = filter.Render(new RenderArgs<InfraAgentSession>(
            BsonSerializer.LookupSerializer<InfraAgentSession>(), BsonSerializer.SerializerRegistry));
        Assert.Contains("ProjectReviewUntil", rendered.ToString(), StringComparison.OrdinalIgnoreCase);
    }
}
