using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class DesignArtifactEvidenceControllerTests
{
    [Theory]
    [InlineData("workspace_output_validation_failed", true)]
    [InlineData("workspace_output_validation_failed token=secret", false)]
    [InlineData("EACCES: permission denied /private/output", false)]
    public void OutputValidationFailureExportUsesAnExactStableCode(string code, bool expected)
    {
        var predicate = typeof(DesignArtifactsController).GetMethod(
            "IsSafeFailureCode", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Assert.NotNull(predicate);
        Assert.Equal(expected, Assert.IsType<bool>(predicate!.Invoke(null, [code])));
    }

    [Fact]
    public void RunResponseKeepsAuditCountWithoutAnObsoleteCallLimit()
    {
        var projection = typeof(DesignArtifactsController).GetMethod(
            "ToDto", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Assert.NotNull(projection);
        var response = projection!.Invoke(null, [new DesignArtifactRun { RuntimeModelCallCount = 120 }]);
        var dto = JsonSerializer.SerializeToElement(response, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal(120, dto.GetProperty("runtimeModelCallCount").GetInt32());
        Assert.False(dto.TryGetProperty("runtimeModelCallLimit", out _));
        Assert.Equal("legacy-unfrozen", dto.GetProperty("llmRequestPolicyState").GetString());
        var frozen = new DesignArtifactRun { LlmRequestPolicy = new DesignArtifactLlmRequestPolicy { Model = "frozen", Temperature = 0.4 } };
        var before = frozen.ToBson();
        var projected = JsonSerializer.SerializeToElement(projection.Invoke(null, [frozen]), new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.Equal("frozen", projected.GetProperty("llmRequestPolicyState").GetString());
        Assert.Equal("frozen", projected.GetProperty("llmRequestPolicy").GetProperty("model").GetString());
        Assert.Equal(before, frozen.ToBson());
        Assert.DoesNotContain("apiKey", projected.GetProperty("llmRequestPolicy").GetRawText(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task EvidenceExport_ShouldCorrelateConcurrentSessionsAndRejectCrossUserAccess()
    {
        await using var fixture = await EvidenceMongoFixture.CreateAsync();
        var createdAt = DateTime.UtcNow.AddMinutes(-2);
        var runA = Run("run-a", "owner-user", createdAt);
        runA.ArtifactSiteId = "site-a";
        runA.ArtifactRevisionId = "version-a";
        runA.WorkspaceResultAssetKey = "private/result-a.json";
        runA.WorkspaceResultSha256 = new string('a', 64);
        runA.WorkspaceManifestSha256 = new string('b', 64);
        var runB = Run("run-b", "owner-user", createdAt.AddSeconds(1));
        runB.ArtifactSiteId = "site-b";
        runB.ArtifactRevisionId = "version-target";
        runB.WorkspaceResultSha256 = new string('c', 64);
        runB.WorkspaceManifestSha256 = new string('d', 64);
        runB.WorkspacePendingResultAssetKey = "private/result-b.json";
        runB.WorkspacePendingResultAttemptId = "attempt-b";
        runB.WorkspacePendingResultWriteState = DesignWorkspaceResultWriteStates.Stored;
        await fixture.Db.DesignArtifactRuns.InsertManyAsync([runA, runB]);
        await fixture.Db.InfraAgentSessions.InsertManyAsync([
            Session("map-session-a", "cds-workspace-a", runA.Id, runA.UserId, createdAt),
            Session("map-session-b", "cds-workspace-b", runB.Id, runB.UserId, createdAt.AddSeconds(1)),
            Session("foreign-session", "foreign-workspace", runA.Id, "other-user", createdAt.AddMinutes(1)),
        ]);
        await fixture.Db.HostedSiteRevisions.InsertManyAsync([
            new HostedSiteRevision
            {
                Id = "version-a",
                SiteId = "site-a",
                CreatedByUserId = "owner-user",
                Status = HostedSiteRevisionStatuses.Published,
                Source = HostedSiteRevisionSources.AiEdit,
                PublishedAt = createdAt.AddMinutes(1),
            },
            new HostedSiteRevision
            {
                Id = "version-target",
                SiteId = "site-b",
                CreatedByUserId = "owner-user",
                Status = HostedSiteRevisionStatuses.Published,
                Source = HostedSiteRevisionSources.AiEdit,
                PublishedAt = createdAt,
            },
            new HostedSiteRevision
            {
                Id = "version-b",
                SiteId = "site-b",
                CreatedByUserId = "owner-user",
                Status = HostedSiteRevisionStatuses.Draft,
                Source = HostedSiteRevisionSources.Rollback,
                ParentRevisionId = "version-old",
                RollbackTargetRevisionId = "version-target",
                LastPublishFailureCode = "rollback_publish_failed",
                LastPublishFailedAt = createdAt.AddMinutes(1),
                CreatedAt = createdAt.AddMinutes(1),
            },
        ]);
        await fixture.Db.InfraAgentEvents.InsertManyAsync([
            new InfraAgentEvent
            {
                SessionId = "map-session-b",
                Seq = 1,
                Type = InfraAgentEventTypes.Error,
                PayloadJson = "{\"code\":\"open_design_run_timeout\",\"message\":\"secret=do-not-export\"}",
            },
            new InfraAgentEvent
            {
                SessionId = "map-session-b",
                Seq = 2,
                Type = InfraAgentEventTypes.Error,
                PayloadJson = "{\"code\":\"secretdonotexport\"}",
            },
        ]);
        var foreignAudit = Audit("foreign-audit", "foreign-request", runA.Id, "other-user", createdAt.AddMinutes(1));
        foreignAudit.Provider = "secret-provider";
        foreignAudit.ApiBase = "https://secret.example/token=value";
        foreignAudit.Error = "secret=do-not-export";
        await fixture.GatewayDb.LlmRequestLogs.InsertManyAsync([
            Audit("audit-a", "request-a", runA.Id, runA.UserId, createdAt),
            Audit("audit-b", "request-b", runB.Id, runB.UserId, createdAt.AddSeconds(1)),
            foreignAudit,
        ]);

        var controller = BuildController(fixture, "owner-user");
        var results = await Task.WhenAll(controller.GetEvidence(runA.Id), controller.GetEvidence(runB.Id));
        var evidenceA = Data(Assert.IsType<OkObjectResult>(results[0]));
        var evidenceB = Data(Assert.IsType<OkObjectResult>(results[1]));

        Assert.Equal("map-session-a", evidenceA.GetProperty("sessionId").GetString());
        Assert.Equal("cds-workspace-a", evidenceA.GetProperty("workspaceId").GetString());
        Assert.Equal("version-a", evidenceA.GetProperty("versionId").GetString());
        Assert.Equal("audit-a", evidenceA.GetProperty("llmgwAuditId").GetString());
        Assert.Equal("committed", evidenceA.GetProperty("manifestCommit").GetProperty("state").GetString());
        Assert.Equal(new string('b', 64), evidenceA.GetProperty("manifestSha256").GetString());
        Assert.Equal("https://map.example/api/design-artifacts/runtime/run-a/llm/v1",
            evidenceA.GetProperty("authority").GetProperty("baseUrl").GetString());
        Assert.Equal("map-managed", evidenceA.GetProperty("authority").GetProperty("model").GetString());
        Assert.Equal("stored", evidenceB.GetProperty("manifestCommit").GetProperty("state").GetString());
        Assert.Equal("open_design_run_timeout",
            evidenceB.GetProperty("runtimeFailure").GetProperty("code").GetString());
        Assert.Equal("rollback_publish_failed",
            evidenceB.GetProperty("version").GetProperty("latestRollback").GetProperty("publishFailureCode").GetString());
        Assert.NotEqual(evidenceA.GetProperty("sessionId").GetString(), evidenceB.GetProperty("sessionId").GetString());
        Assert.NotEqual(evidenceA.GetProperty("workspaceId").GetString(), evidenceB.GetProperty("workspaceId").GetString());

        var serialized = JsonSerializer.Serialize(results, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.DoesNotContain("secret=do-not-export", serialized, StringComparison.Ordinal);
        Assert.DoesNotContain("secret-provider", serialized, StringComparison.Ordinal);
        Assert.DoesNotContain("foreign-audit", serialized, StringComparison.Ordinal);
        Assert.IsType<NotFoundObjectResult>(
            await BuildController(fixture, "other-user").GetEvidence(runA.Id));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task EvidenceExport_ShouldExposeOnlyStableCodesForRuntimeFailureClasses()
    {
        await using var fixture = await EvidenceMongoFixture.CreateAsync();
        var cases = new[]
        {
            (RunId: "timeout-run", Code: "open_design_run_timeout"),
            (RunId: "crash-run", Code: "open_design_execution_failed"),
            (RunId: "generic-runtime-run", Code: "open_design_run_failed"),
            (RunId: "invalid-output-run", Code: "design_output_invalid"),
            (RunId: "output-validation-run", Code: "workspace_output_validation_failed"),
            (RunId: "unauthorized-run", Code: "workspace_transfer_invalid"),
        };
        var createdAt = DateTime.UtcNow.AddMinutes(-1);
        await fixture.Db.DesignArtifactRuns.InsertManyAsync(cases.Select((item, index) =>
            Run(item.RunId, "owner-user", createdAt.AddSeconds(index))));
        await fixture.Db.InfraAgentSessions.InsertManyAsync(cases.Select((item, index) =>
            Session($"session-{index}", $"workspace-{index}", item.RunId, "owner-user", createdAt.AddSeconds(index))));
        await fixture.Db.InfraAgentEvents.InsertManyAsync(cases.Select((item, index) => new InfraAgentEvent
        {
            SessionId = $"session-{index}",
            Seq = 1,
            Type = InfraAgentEventTypes.Error,
            PayloadJson = JsonSerializer.Serialize(new
            {
                code = item.Code,
                message = "token=must-not-be-exported https://provider.example/private",
            }),
        }));

        var controller = BuildController(fixture, "owner-user");
        var results = await Task.WhenAll(cases.Select(item => controller.GetEvidence(item.RunId)));
        for (var index = 0; index < cases.Length; index++)
        {
            var evidence = Data(Assert.IsType<OkObjectResult>(results[index]));
            Assert.Equal(cases[index].Code,
                evidence.GetProperty("runtimeFailure").GetProperty("code").GetString());
            Assert.True(evidence.GetProperty("runtimeFailure").GetProperty("runFailed").GetBoolean());
        }
        var serialized = JsonSerializer.Serialize(results, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.DoesNotContain("must-not-be-exported", serialized, StringComparison.Ordinal);
        Assert.DoesNotContain("provider.example", serialized, StringComparison.Ordinal);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration)]
    public async Task DeliveryBillingUsesOnlyLastPhysicalCallOfTheMatchingWorkspace()
    {
        await using var fixture = await EvidenceMongoFixture.CreateAsync();
        var at = DateTime.UtcNow.AddMinutes(-2);
        const string transport = "design_gateway_response_failed";
        var run = Run("delivery-run", "writer", at);
        run.DeliveryTemplateId = "tutorial";
        run.DeliverySessionContainers = true;
        run.DeliveryRuntimeSessionId = "session-last";
        run.DeliveryRuntimeExecutions = [new("workspace-last", "digest", null)];
        run.LifecycleFailureCode = transport;
        run.RuntimeFailure = new() { Code = transport };
        run.UpdatedAt = at.AddSeconds(90);
        var session = Session("session-last", "workspace-last", run.Id, run.UserId, at.AddSeconds(5));
        session.StartedAt = at.AddSeconds(10);
        session.StoppedAt = at.AddSeconds(80);
        await fixture.Db.DesignArtifactRuns.InsertOneAsync(run);
        await fixture.Db.InfraAgentSessions.InsertOneAsync(session);
        var controller = BuildController(fixture, run.UserId);
        var logs = fixture.GatewayDb.LlmRequestLogs;
        LlmRequestLog Refusal(string id, int second)
        {
            var item = Audit(id, id, run.Id, run.UserId, at.AddSeconds(second));
            item.AppCallerCode = DesignArtifactGatewayGrantService.CallerFor(run);
            item.Model = "physical";
            item.Status = "failed";
            item.StatusCode = 502;
            item.EndedAt = item.StartedAt.AddSeconds(1);
            item.AnswerText = """{"_gateway_audit":"native-responses-terminal-usage","error":{"code":"credit_balance_exhausted","type":"insufficient_quota","message":"private"}}""";
            return item;
        }
        async Task Check(string expected)
        {
            var dto = Data(Assert.IsType<OkObjectResult>(await controller.GetRun(run.Id)));
            Assert.Equal(expected, dto.GetProperty("failureCode").GetString());
            Assert.Equal(transport, dto.GetProperty("runtimeFailure").GetProperty("code").GetString());
            Assert.DoesNotContain("private", dto.GetRawText());
            if (expected == "LLM_INSUFFICIENT_BALANCE") Assert.Contains("账户余额不足", dto.GetProperty("error").GetString());
            if (expected == "LLM_QUOTA_EXCEEDED") Assert.Contains("用量上限", dto.GetProperty("error").GetString());
        }
        var foreign = Refusal("foreign", 41);
        foreign.UserId = "other";
        var unrelated = Refusal("different-caller", 42);
        unrelated.AppCallerCode = "another";
        var outside = Refusal("different-source", 43);
        outside.SourceSystem = "other";
        await logs.InsertManyAsync([Refusal("before", 7), foreign, unrelated, outside]);
        await Check(transport);
        var skipped = Refusal("no-upstream", 40);
        skipped.Model = "";
        await logs.InsertManyAsync([Refusal("actual", 12), skipped]);
        await Check("LLM_INSUFFICIENT_BALANCE");
        Assert.IsType<NotFoundObjectResult>(await BuildController(fixture, "other").GetRun(run.Id));
        var ok = Refusal("later-success", 20);
        ok.Status = "succeeded";
        ok.StatusCode = 200;
        await logs.InsertOneAsync(ok);
        await Check(transport);
        var text = Refusal("later-unknown", 24);
        text.AnswerText = """{"_gateway_audit":"native-responses-terminal-usage","error":{"message":"private 余额不足"}}""";
        text.StatusCode = 429;
        await logs.InsertOneAsync(text);
        await Check(transport);
        var keyLimit = Refusal("key-limit", 26);
        keyLimit.StatusCode = 403;
        keyLimit.AnswerText = """{"_gateway_audit":"native-responses-terminal-usage","error":{"code":403,"message":"private","metadata":{"limit_source":"openrouter_key_limit"}}}""";
        await logs.InsertOneAsync(keyLimit);
        await Check("LLM_QUOTA_EXCEEDED");
        var temporary = Refusal("in-flight", 29);
        temporary.StatusCode = 403;
        temporary.AnswerText = keyLimit.AnswerText.Replace("openrouter_key_limit", "openrouter_in_flight_budget");
        await logs.InsertOneAsync(temporary);
        await Check(transport);
        await logs.InsertOneAsync(Refusal("after", 82));
        await Check(transport);
        var persisted = await fixture.Db.DesignArtifactRuns.Find(r => r.Id == run.Id).SingleAsync();
        Assert.Equal(transport, persisted.LifecycleFailureCode);
        Assert.Equal(RunStatuses.Error, persisted.Status);
    }

    private static DesignArtifactRun Run(string id, string userId, DateTime createdAt) => new()
    {
        Id = id,
        UserId = userId,
        Status = RunStatuses.Error,
        Runtime = DesignArtifactRuntimes.OpenDesign,
        CreatedAt = createdAt,
        UpdatedAt = createdAt,
    };

    private static InfraAgentSession Session(
        string id,
        string cdsSessionId,
        string runId,
        string userId,
        DateTime createdAt) => new()
    {
        Id = id,
        CdsSessionId = cdsSessionId,
        TraceId = runId,
        UserId = userId,
        ModelBaseUrl = $"https://map.example/api/design-artifacts/runtime/{runId}/llm/v1?ignored=true",
        Model = "map-managed",
        Runtime = InfraAgentRuntimes.OpenDesign,
        WorkloadKind = InfraAgentWorkloadKinds.DesignArtifact,
        IsolationMode = InfraAgentIsolationModes.SessionContainer,
        CreatedAt = createdAt,
    };

    private static LlmRequestLog Audit(
        string id,
        string requestId,
        string runId,
        string userId,
        DateTime startedAt) => new()
    {
        Id = id,
        RequestId = requestId,
        RunId = runId,
        UserId = userId,
        Status = "succeeded",
        StatusCode = 200,
        AppCallerCode = "prd-agent-api.design-artifact.remote",
        SourceSystem = "map",
        LogicalModelPublicId = "map-default",
        StartedAt = startedAt,
    };

    private static DesignArtifactsController BuildController(EvidenceMongoFixture fixture, string userId)
    {
        var controller = new DesignArtifactsController(
            fixture.Db,
            Mock.Of<IRunEventStore>(),
            Mock.Of<IRunQueue>(),
            Mock.Of<IDesignArtifactProviderCatalog>(),
            Mock.Of<IDesignKnowledgeSnapshotResolver>(),
            fixture.GatewayDb,
            Mock.Of<IDesignArtifactCancellationCoordinator>(), new ConfigurationBuilder().Build(), Mock.Of<IHostedSiteService>());
        controller.ControllerContext = new ControllerContext
        {
            HttpContext = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", userId)], "test")),
            },
        };
        return controller;
    }

    private static JsonElement Data(OkObjectResult result)
        => JsonSerializer.SerializeToElement(result.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web))
            .GetProperty("data");

    internal sealed class EvidenceMongoFixture : IAsyncDisposable
    {
        private readonly MongoClient _client;
        private readonly string _mapDatabaseName;
        private readonly string _gatewayDatabaseName;

        private EvidenceMongoFixture(MongoClient client, string connectionString, string suffix)
        {
            _client = client;
            _mapDatabaseName = $"design_evidence_map_{suffix}";
            _gatewayDatabaseName = $"design_evidence_gateway_{suffix}";
            Db = new MongoDbContext(connectionString, _mapDatabaseName, _gatewayDatabaseName);
            GatewayDb = new LlmGatewayDataContext(connectionString, _gatewayDatabaseName);
        }

        internal MongoDbContext Db { get; }
        internal LlmGatewayDataContext GatewayDb { get; }

        internal static async Task<EvidenceMongoFixture> CreateAsync()
        {
            var connectionString = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                                   ?? "mongodb://127.0.0.1:27017";
            var settings = MongoClientSettings.FromConnectionString(connectionString);
            settings.ServerSelectionTimeout = TimeSpan.FromSeconds(3);
            var client = new MongoClient(settings);
            await client.GetDatabase("admin").RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));
            return new EvidenceMongoFixture(client, connectionString, Guid.NewGuid().ToString("N"));
        }

        public async ValueTask DisposeAsync()
        {
            await _client.DropDatabaseAsync(_mapDatabaseName);
            await _client.DropDatabaseAsync(_gatewayDatabaseName);
        }
    }
}
