using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Services.InfraAgentSessions;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class InfraAgentWorkspaceVersionMongoTests
{
    [Theory]
    [InlineData(0)]
    [InlineData(2)]
    [InlineData(3)]
    [Trait("Category", "Integration")]
    public async Task OpenDesignStartDistinguishesUnallocatedRetryFromContinuation(int unconfirmedStops)
    {
        var uri = Environment.GetEnvironmentVariable("MAP_WORKSPACE_VERSION_TEST_MONGO");
        Assert.False(string.IsNullOrWhiteSpace(uri), "请指定隔离 MongoDB");
        var databaseName = $"map_workspace_version_test_{Guid.NewGuid():N}";
        var db = new MongoDbContext(uri!, databaseName);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var ct = timeout.Token;
        var connection = new InfraConnection
        {
            Id = "workspace-connection",
            PartnerBaseUrl = "https://cds.example.test",
            ProjectId = "workspace-project",
            WorkspaceOnly = true
        };
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(x => x.GetRawAsync(connection.Id, It.IsAny<CancellationToken>())).ReturnsAsync(connection);
        connections.Setup(x => x.TryUnprotectLongTokenAsync(connection.Id, It.IsAny<CancellationToken>(), false))
            .ReturnsAsync("test-connection-token");
        const string trace = "delivery-task";
        var digest = $"sha256:{new string('a', 64)}";
        using var cds = new WorkspaceStartResponder(digest, unconfirmedStops);
        using var http = new HttpClient(cds);
        var profiles = new Mock<IInfraAgentRuntimeProfileService>();
        // An unrelated profile can be picked by ResolveAsync(null) even if it is not the default.
        profiles.Setup(x => x.ResolveAsync(It.IsAny<string?>(), It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new InfraAgentRuntimeProfileSecretView(
                "unrelated", "personal", "claude-sdk", "anthropic", "https://example.test", "personal-model",
                1, 1024, 240, "restricted", 10, "not-used"));
        var service = new InfraAgentSessionService(db, NullLogger<InfraAgentSessionService>.Instance,
            connections.Object, profiles.Object, null,
            Mock.Of<IInfraAgentRuntimeJobQueue>(), Mock.Of<IAgentToolRegistry>(), http);
        var request = new StartInfraAgentSessionRequest(InfraAgentRuntimes.OpenDesign, "map-managed",
            new InfraAgentManagedLaunchRequest("https://map.example.test/llm/v1", "openai", "test-model-token",
                new InfraAgentWorkspaceTransferRequest("map-design-workspace-v1", "https://map.example.test/input",
                    "test-input-sha", "https://map.example.test/result", "test-transfer-token", "test-revision",
                    1024, 2048, ["index.html"])));

        async Task CreateSession(string id, string owner, string task, DateTime? startedAt = null)
        {
            await db.InfraAgentSessions.InsertOneAsync(new InfraAgentSession
            {
                Id = id, UserId = owner, TraceId = task, ConnectionId = connection.Id,
                CdsProjectId = connection.ProjectId, Runtime = InfraAgentRuntimes.OpenDesign,
                WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact,
                IsolationMode = InfraAgentIsolationModes.SessionContainer, StartedAt = startedAt
            }, cancellationToken: ct);
        }

        try
        {
            await CreateSession("failed-first-start", "author-a", trace);
            await Assert.ThrowsAsync<InfraAgentSessionException>(
                () => service.StartAsync("author-a", "failed-first-start", request, ct));
            var failed = await db.InfraAgentSessions.Find(row => row.Id == "failed-first-start").SingleAsync(ct);
            Assert.NotNull(failed.StartedAt);
            Assert.False(failed.CdsWorkspaceLaunchConfirmed);

            await CreateSession("retry", "author-a", trace);
            await service.StartAsync("author-a", "retry", request, ct);
            var started = await db.InfraAgentSessions.Find(row => row.Id == "retry").SingleAsync(ct);
            Assert.True(started.CdsWorkspaceLaunchConfirmed);
            Assert.Equal(900, started.TimeoutSeconds);
            Assert.Null(started.RuntimeProfileId);
            Assert.All(cds.Timeouts, seconds => Assert.Equal(900, seconds));
            profiles.VerifyNoOtherCalls();
            Assert.Equal(digest, started.CdsWorkspaceImageDigest);

            await CreateSession("continuation", "author-a", trace);
            await service.StartAsync("author-a", "continuation", request, ct);
            await CreateSession("other-author", "author-b", trace);
            await service.StartAsync("author-b", "other-author", request, ct);

            await CreateSession("legacy-history", "author-a", "legacy-task", DateTime.UtcNow.AddHours(-1));
            await CreateSession("legacy-continuation", "author-a", "legacy-task");
            await service.StartAsync("author-a", "legacy-continuation", request, ct);

            Assert.Equal(new (bool, string?)[]
            {
                (false, null), (false, null), (true, digest), (false, null), (true, null)
            }, cds.Transfers);

            var audit = await db.ApiRequestLogs.Find(row => row.AppId == "cds-workspace").ToListAsync(ct);
            Assert.Equal(5, audit.Count);
            var rejected = Assert.Single(audit, row => row.StatusCode == 422);
            Assert.Equal("workspace_transfer_invalid", rejected.ErrorCode);
            Assert.Contains("failed", rejected.ResponseBody);
            Assert.All(audit, row =>
            {
                Assert.Equal("outbound", row.Direction);
                Assert.Contains("create", row.RequestBody);
                Assert.NotNull(row.EndedAt);
                var snapshot = JsonSerializer.Serialize(row);
                Assert.DoesNotContain("test-transfer-token", snapshot);
                Assert.DoesNotContain("test-model-token", snapshot);
                Assert.DoesNotContain("input rejected before allocation", snapshot);
                Assert.DoesNotContain("test-connection-token", snapshot);
            });

            await CreateSession("explicit", "author-a", "explicit-task");
            await db.InfraAgentSessions.UpdateOneAsync(x => x.Id == "explicit",
                Builders<InfraAgentSession>.Update.Set(x => x.RuntimeProfileId, "unrelated"), cancellationToken: ct);
            var explicitStart = await service.StartAsync("author-a", "explicit", request, ct);
            Assert.Equal(240, explicitStart?.TimeoutSeconds);
            Assert.Equal(240, cds.Timeouts.Last());

            await CreateSession("missing", "author-a", "missing-task");
            await db.InfraAgentSessions.UpdateOneAsync(x => x.Id == "missing",
                Builders<InfraAgentSession>.Update.Set(x => x.RuntimeProfileId, "deleted-profile"), cancellationToken: ct);
            var missing = await Assert.ThrowsAsync<InfraAgentSessionException>(
                () => service.StartAsync("author-a", "missing", request, ct));
            Assert.Equal(InfraAgentSessionErrorCodes.RuntimeProfileInvalid, missing.ErrorCode);
            Assert.Equal(6, cds.Transfers.Count);

            // A transient project health-check failure is not a revocation. Existing
            // workspaces must still be stopped using exactly the same binding.
            connection.Status = "unreachable";
            if (unconfirmedStops == 3)
            {
                var failure = await Assert.ThrowsAsync<InfraAgentSessionException>(
                    () => service.StopAsync("author-a", "retry", ct));
                Assert.Equal(3, cds.Stops);
                var persisted = await db.InfraAgentSessions.Find(x => x.Id == "retry").SingleAsync(ct);
                Assert.Equal(InfraAgentSessionStatuses.Failed, persisted.Status);
                Assert.Equal("cds-start-2", persisted.CdsSessionId);
                Assert.Equal(502, failure.HttpStatus);
                Assert.Null(failure.UpstreamStatus);
                Assert.Equal("workspace_cleanup_unconfirmed", failure.ErrorCode);
                Assert.Null(failure.UpstreamCode);
                Assert.Contains("尚未确认", failure.Message);
                Assert.Contains("尚未确认", persisted.LastError);
                Assert.DoesNotContain("HTTP 200", persisted.LastError);
            }
            // A later call can settle a failed cleanup on the same binding. Once stopped, it is a local no-op.
            var stopped = await service.StopAsync("author-a", "retry", ct);
            Assert.Equal(InfraAgentSessionStatuses.Stopped, stopped?.Status);
            Assert.Equal(unconfirmedStops + 1, cds.Stops);
            var eventCount = await db.InfraAgentEvents.CountDocumentsAsync(x => x.SessionId == "retry", cancellationToken: ct);
            var duplicate = await service.StopAsync("author-a", "retry", ct);
            Assert.Equal(InfraAgentSessionStatuses.Stopped, duplicate?.Status);
            Assert.Equal(unconfirmedStops + 1, cds.Stops);
            Assert.Equal(eventCount, await db.InfraAgentEvents.CountDocumentsAsync(x => x.SessionId == "retry", cancellationToken: ct));
            Assert.Equal(6, cds.Transfers.Count);
        }
        finally
        {
            await db.Database.Client.DropDatabaseAsync(databaseName);
        }
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task WorkspaceVerificationDoesNotAcceptPreviousHealthOrRemapRevokedConnection()
    {
        var uri = Environment.GetEnvironmentVariable("MAP_WORKSPACE_VERSION_TEST_MONGO");
        Assert.False(string.IsNullOrWhiteSpace(uri), "请指定隔离 MongoDB");
        var db = new MongoDbContext(uri!, $"map_workspace_version_test_{Guid.NewGuid():N}");
        var revoked = new InfraConnection
        {
            Id = "revoked", Status = "revoked", LastProbeOk = true, LongTokenExpiresAt = DateTime.UtcNow.AddDays(1),
            ProjectId = "same-project", PartnerBaseUrl = "https://cds.example.test"
        };
        var connections = new Mock<IInfraConnectionService>();
        connections.Setup(x => x.GetRawAsync(revoked.Id, It.IsAny<CancellationToken>())).ReturnsAsync(revoked);
        using var http = new HttpClient(new WorkspaceStartResponder("unused"));
        var service = new InfraAgentSessionService(db, NullLogger<InfraAgentSessionService>.Instance,
            connections.Object, Mock.Of<IInfraAgentRuntimeProfileService>(), null,
            Mock.Of<IInfraAgentRuntimeJobQueue>(), Mock.Of<IAgentToolRegistry>(), http);
        try
        {
            await db.InfraConnections.InsertOneAsync(new InfraConnection
            {
                Id = "replacement", ProjectId = revoked.ProjectId, Status = "active", Partner = revoked.Partner,
                LongTokenEncrypted = "test", LongTokenExpiresAt = DateTime.UtcNow.AddDays(1)
            });
            foreach (var probeOk in new[] { true, false })
            {
                revoked.LastProbeOk = probeOk;
                var error = await Assert.ThrowsAsync<InfraAgentSessionException>(() =>
                    service.ListRuntimeProvidersAsync("author", revoked.Id, CancellationToken.None));
                Assert.Equal(InfraAgentSessionErrorCodes.ConnectionNotActive, error.ErrorCode);
            }
            connections.Verify(x => x.TryReactivateIfTokenValidAsync(It.IsAny<string>(), It.IsAny<CancellationToken>()), Times.Never);
        }
        finally
        {
            await db.Database.Client.DropDatabaseAsync(db.Database.DatabaseNamespace.DatabaseName);
        }
    }

    private sealed class WorkspaceStartResponder(string digest, int unconfirmedStops = 0) : HttpMessageHandler
    {
        public int Stops { get; private set; }
        public List<int> Timeouts { get; } = [];
        public List<(bool, string?)> Transfers { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            if (request.RequestUri?.AbsolutePath == "/api/projects/workspace-project/agent-sessions/cds-start-2/stop")
            {
                Stops++;
                // A truncated response and a pending cleanup cannot retire a workspace.
                object item = Stops <= unconfirmedStops && Stops != 2
                    ? new { id = "cds-start-2", status = "stopped" }
                    : new
                    {
                        id = "cds-start-2", projectId = "workspace-project", status = "stopped",
                        runtime = "open-design", workloadKind = "design-artifact",
                        isolation = new
                        {
                            mode = "session-container", ownedBy = "cds-remote-agent",
                            resourcePolicyEnforcedPerSession = true
                        },
                        resourceCleanupPending = Stops <= unconfirmedStops, creationFailure = (object?)null
                    };
                return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { item }) };
            }
            Assert.Equal("/api/projects/workspace-project/agent-sessions", request.RequestUri?.AbsolutePath);
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            Timeouts.Add(body.RootElement.GetProperty("resourcePolicy").GetProperty("timeoutSeconds").GetInt32());
            var transfer = body.RootElement.GetProperty("workspaceTransfer");
            Transfers.Add((transfer.GetProperty("continuingRun").GetBoolean(),
                transfer.TryGetProperty("previousImageDigest", out var previous) ? previous.GetString() : null));
            var id = $"cds-start-{Transfers.Count}";
            if (Transfers.Count == 1)
                return new HttpResponseMessage(HttpStatusCode.UnprocessableEntity)
                {
                    Content = JsonContent.Create(new
                    {
                        item = new { id, status = "failed" },
                        error = new { code = "workspace_transfer_invalid", message = "input rejected before allocation" }
                    })
                };
            return new HttpResponseMessage(HttpStatusCode.Created)
            {
                Content = JsonContent.Create(new { item = new
                {
                    id, status = "idle", runtimeImage = $"ghcr.io/example/open-design@{digest}"
                } })
            };
        }
    }
}
