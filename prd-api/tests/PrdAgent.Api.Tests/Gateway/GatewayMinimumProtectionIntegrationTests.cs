using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services.Speech;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.LlmGateway;
using PrdAgent.Core.Services;
using PrdAgent.GatewayTransport;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.LlmGateway;
using PrdAgent.LlmGatewayHost;
using PrdAgent.LlmGw.Auth;
using PrdAgent.LlmGw.Governance;
using PrdAgent.LlmGw.Models;
using Shouldly;
using Xunit;

namespace PrdAgent.Api.Tests.Gateway;

/// <summary>
/// 真 Mongo + 生产 serving 端点/密钥门与控制台授权。仅使用本地隔离数据库和计数上游，零收费调用。
/// 必须显式设置 MONGODB_TEST_CONNECTION；连不上则测试失败，禁止把未执行冒充通过。
/// </summary>
[Trait("Category", "Integration")]
public sealed class GatewayMinimumProtectionIntegrationTests
{
    private const string InternalKey = "phase0-local-internal-key";
    private const string Tenant = "tenant_map_internal";
    private const string Caller = "future-business.omitted-protection::chat";
    private static readonly string ManualPermitId = Guid.NewGuid().ToString("N");
    private static readonly string AutomaticPermitId = Guid.NewGuid().ToString("N");

    [Fact]
    public async Task SpeechUsesIndividualWindowsAndAuditedTemporaryBoostWithTenantCeiling()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmGateway:MinimumProtection:AutomaticAppCallerPerDay"] = "1",
            ["LlmGateway:MinimumProtection:AutomaticTenantPerDay"] = "3",
        }).Build();
        var coordinator = new GatewayMinimumProtectionCoordinator(database.Data, config,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayMinimumProtectionCoordinator>.Instance);
        Task<GatewayMinimumProtectionDecision> Send(string owner)
        {
            var http = new DefaultHttpContext();
            http.Items[GatewayTaskAdmission.HttpContextPermitKey] = new GatewayTaskPermitRecord
                { Origin = "agent", ActorUserId = owner, TenantId = Tenant, SubjectUserIds = [owner] };
            http.Items[GatewayTaskAdmission.HttpContextSubjectKey] = owner;
            var key = new GatewayKeyAuthorization(true, true, 200, "", "", TenantId: Tenant, LegacySharedKey: true, ClientCode: "map-internal");
            return coordinator.CheckAsync(Tenant, "mcp-speech.synthesize::tts", "tts", null, Guid.NewGuid().ToString("N"),
                GatewayMinimumRequestIdentity.Resolve(http, key, "map", "gw-native"), null, null, default);
        }
        (await Send("a")).Rejected.ShouldBeFalse();
        (await Send("a")).Scope.ShouldBe("speech-user");
        (await Send("b")).Rejected.ShouldBeFalse();
        var queue = new SpeechQueue(database.Data.Database, Tenant, SpeechRequestRate.UserKey(Tenant, "a"),
            "automatic", "map", DateTime.UtcNow.AddHours(1));
        (await queue.NextAsync(default)).ShouldNotBeNull();
        var reliefs = database.Data.Database.GetCollection<BsonDocument>(SpeechRequestRate.Reliefs);
        var slot = new BsonDocument { ["TenantId"] = Tenant, ["Caller"] = "" };
        await reliefs.InsertOneAsync(new BsonDocument
            { ["_id"] = slot, ["TenantId"] = Tenant, ["ExpiresAt"] = DateTime.UtcNow.AddMinutes(15) });
        (await queue.NextAsync(default)).ShouldBeNull();
        await reliefs.UpdateOneAsync(Builders<BsonDocument>.Filter.Eq("_id", slot),
            Builders<BsonDocument>.Update.Set("RestoredAt", DateTime.UtcNow));
        (await queue.NextAsync(default)).ShouldNotBeNull();
        await database.Data.Database.GetCollection<BsonDocument>("users").InsertOneAsync(
            new BsonDocument { ["_id"] = "a", ["Username"] = "alice", ["DisplayName"] = "甲", ["Status"] = 0 });
        await using var console = await Console(database);
        var client = console.GetTestClient();
        const string path = "/gw/logs/consumption-alerts/speech-rate";
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "viewer"));
        (await client.GetAsync(path)).StatusCode.ShouldBe(HttpStatusCode.Forbidden);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync("foreign", "admin"));
        (await client.GetAsync(path)).StatusCode.ShouldBe(HttpStatusCode.Forbidden);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        using var lookup = JsonDocument.Parse(await client.GetStringAsync(path + "?account=alice"));
        var key = lookup.RootElement.GetProperty("data").GetProperty("matches")[0].GetProperty("key").GetString();
        key.ShouldBe(SpeechRequestRate.UserKey(Tenant, "a"));
        var grant = new { username = "alice", key, multiplier = 5, minutes = 60, reason = "制作教程" };
        (await client.PostAsJsonAsync(path, grant)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await client.PostAsJsonAsync(path, grant)).StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await queue.NextAsync(default)).ShouldBeNull();
        (await Send("a")).Rejected.ShouldBeFalse();
        (await Send("c")).Scope.ShouldBe("tenant");
        using var list = JsonDocument.Parse(await client.GetStringAsync(path));
        var id = list.RootElement.GetProperty("data").GetProperty("active")[0].GetProperty("id").GetString();
        (await client.PostAsync($"{path}/{id}/restore", null)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await client.PostAsync($"{path}/{id}/restore", null)).StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await Send("a")).Scope.ShouldBe("speech-user");
        (await database.Data.Database.GetCollection<BsonDocument>("llmgw_operation_audits")
            .CountDocumentsAsync(new BsonDocument { ["Success"] = true, ["TargetType"] = "speech_rate" })).ShouldBe(2);
    }

    [Fact]
    public async Task ManualIndexOptionsCannotBlockRuntimeMinimumProtection()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.Windows.Indexes.CreateOneAsync(new CreateIndexModel<BsonDocument>(
            Builders<BsonDocument>.IndexKeys.Ascending("ExpiresAt"),
            new CreateIndexOptions { Name = "ttl_llmgw_consumption_windows", ExpireAfter = TimeSpan.FromSeconds(7) }));
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            { ["LlmGateway:MinimumProtection:AppCallerPerHour"] = "1" }).Build();
        var coordinator = new GatewayMinimumProtectionCoordinator(database.Data, config,
            Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayMinimumProtectionCoordinator>.Instance);
        var first = await coordinator.CheckAsync(Tenant, Caller, "chat", null, "first", GatewayMinimumRequestIdentity.General, null, null, default);
        var second = await coordinator.CheckAsync(Tenant, Caller, "chat", null, "second", GatewayMinimumRequestIdentity.General, null, null, default);
        first.Rejected.ShouldBeFalse(); second.Rejected.ShouldBeTrue(); second.Count.ShouldBe(2);
        using var cursor = await database.Windows.Indexes.ListAsync();
        var ttl = (await cursor.ToListAsync()).Single(x => x["name"] == "ttl_llmgw_consumption_windows");
        ttl["expireAfterSeconds"].ToInt64().ShouldBe(7);
        (await database.Alerts.CountDocumentsAsync(new BsonDocument("Kind", "blocked"))).ShouldBe(1);
    }

    [Fact]
    public async Task RequestPathDoesNotCreateFixedOrDynamicIndexes()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.Data.Database.CreateCollectionAsync(GatewayMinimumProtectionCoordinator.WindowsCollection);
        await database.Data.Database.CreateCollectionAsync(GatewayMinimumProtectionCoordinator.AlertsCollection);
        await SeedDynamicHistory(database);
        var policy = DynamicPolicy();
        policy["LlmGateway:MinimumProtection:AppCallerPerHour"] = "20";
        var coordinator = new GatewayMinimumProtectionCoordinator(database.Data,
            new ConfigurationBuilder().AddInMemoryCollection(policy).Build(),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayMinimumProtectionCoordinator>.Instance);
        for (var i = 0; i < 6; i++)
            (await coordinator.CheckAsync(Tenant, Caller, "chat", null, $"without-ddl-{i}",
                GatewayMinimumRequestIdentity.General, null, null, default)).Rejected.ShouldBeFalse();
        var alert = await database.Alerts.Find(new BsonDocument("Metric", "request_rate_baseline")).SingleAsync();
        alert["Count"].ToInt64().ShouldBe(6);
        alert["BaselineAverage"].ToDecimal().ShouldBe(2m);
        foreach (var collection in new[] { database.Windows, database.Alerts })
        {
            using var cursor = await collection.Indexes.ListAsync();
            var indexes = await cursor.ToListAsync();
            indexes.Count.ShouldBe(1);
            indexes[0]["name"].AsString.ShouldBe("_id_");
            // Mongo内建唯一_id约束始终保留；不依赖在请求路径执行任何DDL。
            await collection.InsertOneAsync(new BsonDocument("_id", "assert-built-in-unique"));
            await Should.ThrowAsync<MongoWriteException>(() =>
                collection.InsertOneAsync(new BsonDocument("_id", "assert-built-in-unique")));
        }
    }

    [Fact]
    public async Task MissingPoliciesAreBoundedAcrossTwoServingInstancesBeforeUpstream()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var first = await Serving(database, new() { ["AppCallerPerHour"] = 5 });
        await using var second = await Serving(database, new() { ["AppCallerPerHour"] = 5 });
        var responses = await Task.WhenAll(Enumerable.Range(0, 20).Select(i =>
            Send((i % 2 == 0 ? first : second).GetTestClient(), automatic: false)));

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).ShouldBe(5);
        responses.Count(r => r.StatusCode == HttpStatusCode.TooManyRequests).ShouldBe(15);
        database.UpstreamCalls.ShouldBe(5);
        var blocked = responses.First(r => r.StatusCode == HttpStatusCode.TooManyRequests);
        (await blocked.Content.ReadAsStringAsync()).ShouldContain("GATEWAY_SAFETY_LIMITED");
        blocked.Headers.GetValues("X-LLMGW-Safety-Window-Seconds").Single().ShouldBe("3600");
        var warnings = await database.Alerts.Find(new BsonDocument { { "Kind", "warning" } }).ToListAsync();
        warnings.Count.ShouldBe(1);
        warnings[0]["Count"].ToInt64().ShouldBe(5);
        var denials = await database.Alerts.Find(new BsonDocument { { "Kind", "blocked" } }).ToListAsync();
        denials.Count.ShouldBe(1);
        denials[0]["Count"].ToInt64().ShouldBe(20);
    }

    [Fact]
    public async Task DynamicExplicitRateObservationUsesSameGeneralBucketAsFixedProtection()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await SeedDynamicHistory(database);
        var coordinator = new GatewayMinimumProtectionCoordinator(database.Data,
            new ConfigurationBuilder().AddInMemoryCollection(DynamicPolicy()).Build(),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<GatewayMinimumProtectionCoordinator>.Instance);
        for (var index = 0; index < 6; index++)
            (await coordinator.CheckAsync(Tenant, Caller, "chat", null, Guid.NewGuid().ToString("N"),
                new GatewayMinimumRequestIdentity("interactive", null), 1000, 100, default)).Rejected.ShouldBeFalse();
        var alert = await database.Alerts.Find(new BsonDocument("Metric", "request_rate_baseline")).SingleAsync();
        alert["Origin"].AsString.ShouldBe("general");
        alert["Count"].ToInt64().ShouldBe(6);
        alert["BaselineAverage"].ToDecimal().ShouldBe(2m);
        (await database.Windows.CountDocumentsAsync(new BsonDocument("Origin", "interactive"))).ShouldBe(0);
    }

    [Theory]
    [InlineData(false, "TenantPerHour")]
    [InlineData(true, "AutomaticTenantPerHour")]
    public async Task TenantLimitsAggregateDifferentBusinessCallers(bool automatic, string limitName)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await using var app = await Serving(database, new() { [limitName] = 2 });
        var client = app.GetTestClient();
        (await Send(client, automatic, caller: "future-business.first::chat")).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(client, automatic, caller: "future-business.second::chat")).StatusCode.ShouldBe(HttpStatusCode.OK);
        var blocked = await Send(client, automatic, caller: "future-business.third::chat");
        blocked.StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        blocked.Headers.GetValues("X-LLMGW-Safety-Scope").Single().ShouldBe("tenant");
        database.UpstreamCalls.ShouldBe(2);
    }

    [Fact]
    public async Task AlertWriteFailureCannotReleaseCounterOrHardLimit()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.Data.Database.CreateCollectionAsync(GatewayMinimumProtectionCoordinator.AlertsCollection,
            new CreateCollectionOptions<BsonDocument>
            {
                Validator = new BsonDocument("$jsonSchema", new BsonDocument("required", new BsonArray { "test-only-required-field" })),
            });
        await database.AddCallerAsync(Tenant);
        await using var app = await Serving(database, new() { ["AppCallerPerHour"] = 1 });
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        database.UpstreamCalls.ShouldBe(1);
        (await database.Alerts.CountDocumentsAsync(FilterDefinition<BsonDocument>.Empty)).ShouldBe(0);
        var counter = await database.Windows.Find(new BsonDocument
        {
            { "Origin", "general" }, { "Scope", "app-caller" }, { "WindowSeconds", 3600 },
        }).SingleAsync();
        counter["Count"].ToInt64().ShouldBe(2);
    }

    [Fact]
    public async Task RejectedAutomaticRetriesCannotExhaustNormalUserQuota()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var app = await Serving(database, new()
        {
            ["AutomaticAppCallerPerHour"] = 1,
            ["AppCallerPerHour"] = 2,
        });
        var client = app.GetTestClient();
        (await Send(client, true)).StatusCode.ShouldBe(HttpStatusCode.OK);
        for (var i = 0; i < 20; i++)
            (await Send(client, true)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await Send(client, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        database.UpstreamCalls.ShouldBe(2);
        var counter = await database.Windows.Find(new BsonDocument
        {
            { "Origin", "general" }, { "Scope", "app-caller" }, { "WindowSeconds", 3600 },
        }).SingleAsync();
        counter["Count"].ToInt64().ShouldBe(1, "自动调用与被 automatic 闸拒绝的重试不能占用人工操作额度");
    }

    [Fact]
    public async Task SuccessfulAutomaticRequestCannotConsumeLastNormalUserFallbackAdmission()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var app = await Serving(database, new() { ["AppCallerPerHour"] = 2, ["TenantPerHour"] = 2 });
        var client = app.GetTestClient();
        (await Send(client, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(client, true)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(client, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        database.UpstreamCalls.ShouldBe(3);
        var counter = await database.Windows.Find(new BsonDocument
        {
            { "Origin", "general" }, { "Scope", "app-caller" }, { "WindowSeconds", 3600 },
        }).SingleAsync();
        counter["Count"].ToInt64().ShouldBe(2, "一般基线的最后一次准入必须留给正常用户，自动成功调用只占 automatic 窗口");
    }

    [Theory]
    [InlineData("AutomaticAppCallerPerMinute", 60)]
    [InlineData("AutomaticAppCallerPerHour", 3600)]
    [InlineData("AutomaticAppCallerPerDay", 86400)]
    public async Task AutomaticLimitsSurviveRestartAndRevisionChangeWhileManualRequestStillWorks(string limitName, int seconds)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        var limits = new Dictionary<string, int> { [limitName] = 2 };
        await using (var first = await Serving(database, limits))
        {
            (await Send(first.GetTestClient(), true, deployment: "revision-one")).StatusCode.ShouldBe(HttpStatusCode.OK);
            (await Send(first.GetTestClient(), true, deployment: "revision-two")).StatusCode.ShouldBe(HttpStatusCode.OK);
        }
        await using var restarted = await Serving(database, limits);
        var blocked = await Send(restarted.GetTestClient(), true, deployment: "revision-three");
        blocked.StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        blocked.Headers.GetValues("X-LLMGW-Safety-Window-Seconds").Single().ShouldBe(seconds.ToString());
        (await blocked.Content.ReadAsStringAsync()).ShouldContain("AUTOMATIC_CONSUMPTION_LIMITED");
        (await Send(restarted.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        database.UpstreamCalls.ShouldBe(3);
        var automatic = await database.Windows.Find(new BsonDocument
        {
            { "Origin", "automatic" }, { "Scope", "app-caller" }, { "WindowSeconds", seconds },
        }).SingleAsync();
        automatic["Count"].ToInt64().ShouldBe(3, "普通用户请求不能消耗 automatic 窗口");
    }

    [Fact]
    public async Task ExternalCredentialCannotBorrowInteractiveQuotaEvenAtMapNativeIngress()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        const string externalTenant = "tenant-external";
        const string externalKey = "phase0-local-external-key";
        await database.AddCallerAsync(externalTenant);
        await database.Data.Database.GetCollection<LlmGwTenant>("llmgw_tenants")
            .InsertOneAsync(new LlmGwTenant { Id = externalTenant, Name = "External" });
        var record = new GatewayServiceKeyRecord
        {
            TenantId = externalTenant, KeyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(externalKey))).ToLowerInvariant(),
            KeyPrefix = "local-external", SourceSystem = "map", ClientCode = "external-client", Environment = "test", Purpose = "runtime",
            AppCallerCodes = [Caller], IngressProtocols = ["gw-native"], Scopes = ["invoke"],
        };
        await database.Data.Database.GetCollection<GatewayServiceKeyRecord>("llmgw_service_keys").InsertOneAsync(record);
        await database.Data.Database.GetCollection<GatewayServiceKeyDirectoryRecord>("llmgw_service_key_directory")
            .InsertOneAsync(new GatewayServiceKeyDirectoryRecord { TenantId = externalTenant, KeyHash = record.KeyHash, ServiceKeyId = record.Id });
        await using var app = await Serving(database, new() { ["AutomaticAppCallerPerHour"] = 1 });
        (await Send(app.GetTestClient(), true, key: externalKey)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(app.GetTestClient(), true, key: externalKey)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await database.Windows.CountDocumentsAsync(new BsonDocument { { "Origin", "general" } })).ShouldBe(0);
        database.UpstreamCalls.ShouldBe(1);
    }

    [Fact]
    public async Task PositiveConfiguredLimitsRemainAuthoritativeAndProduceDurableAlerts()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant, rate: 2);
        await database.Data.Database.GetCollection<GatewayTenantGovernanceRecord>("llmgw_tenants")
            .InsertOneAsync(new GatewayTenantGovernanceRecord { Id = Tenant, RateLimitPerMinute = 100 });
        await using var app = await Serving(database, new() { ["AppCallerPerMinute"] = 1, ["AppCallerPerHour"] = 1, ["AppCallerPerDay"] = 1 });
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        var denied = await Send(app.GetTestClient(), false);
        denied.StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await denied.Content.ReadAsStringAsync()).ShouldContain("APP_CALLER_RATE_LIMITED");
        (await database.Windows.CountDocumentsAsync(FilterDefinition<BsonDocument>.Empty)).ShouldBe(0,
            "已明确配置普通限额时不覆盖其授权，automatic 仍会额外受保护");
        (await database.Alerts.CountDocumentsAsync(new BsonDocument { { "Kind", "warning" } })).ShouldBe(1);
        (await database.Alerts.CountDocumentsAsync(new BsonDocument { { "Kind", "blocked" } })).ShouldBe(1);
    }

    private const string AlertPath = "/gw/logs/consumption-alerts";
    private const string ReliefPath = AlertPath + "/rate-relief";

    private static async Task<string> StartRelief(HttpClient admin, string alertId, string scope)
    {
        var result = await admin.PostAsJsonAsync(ReliefPath, new { alertId, scope, reason = "短期恢复业务" });
        result.StatusCode.ShouldBe(HttpStatusCode.OK);
        using var response = JsonDocument.Parse(await result.Content.ReadAsStringAsync());
        var data = response.RootElement.GetProperty("data");
        (data.GetProperty("expiresAt").GetDateTime() - data.GetProperty("createdAt").GetDateTime())
            .ShouldBe(TimeSpan.FromMinutes(15));
        return data.GetProperty("id").GetString()!;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RateRelief_CallerStaysIsolatedAndCountedUntilRestored(bool automatic)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var console = await Console(database);
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        var policy = new Dictionary<string, int> { [automatic ? "AutomaticAppCallerPerHour" : "AppCallerPerHour"] = 1 };
        await using var first = await Serving(database, policy);
        await using var second = await Serving(database, policy);
        var gateway = first.GetTestClient();
        (await Send(gateway, automatic)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, automatic)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var denied = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var alertId = denied["_id"].AsString;
        var id = await StartRelief(admin, alertId, "app-caller");
        (await admin.PostAsJsonAsync(ReliefPath, new { alertId, scope = "app-caller", reason = "重复点按" }))
            .StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await Send(second.GetTestClient(), automatic)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, automatic)).StatusCode.ShouldBe(HttpStatusCode.OK);
        var unchanged = await database.Alerts.Find(new BsonDocument("_id", alertId)).SingleAsync();
        unchanged["Count"].ToInt64().ShouldBe(2);
        const string other = "future-business.first::chat";
        (await Send(gateway, automatic, caller: other)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, automatic, caller: other)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var listed = await admin.GetStringAsync($"{AlertPath}?limit=1&alertId={Uri.EscapeDataString(alertId)}");
        using var response = JsonDocument.Parse(listed);
        var data = response.RootElement.GetProperty("data");
        data.GetProperty("items")[0].GetProperty("id").GetString().ShouldBe(alertId);
        data.GetProperty("rateReliefs")[0].GetProperty("appCallerCode").GetString().ShouldBe(Caller);

        var remote = console.GetTestClient();
        remote.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync("another", "admin"));
        (await remote.GetStringAsync(AlertPath)).ShouldNotContain(id);
        (await remote.PostAsJsonAsync($"{ReliefPath}/{id}/restore", new { reason = "其他租户" }))
            .StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await remote.PostAsJsonAsync(ReliefPath, new { alertId, scope = "tenant", reason = "其他租户" }))
            .StatusCode.ShouldBe(HttpStatusCode.NotFound);
        await database.Alerts.UpdateOneAsync(new BsonDocument("_id", alertId),
            new BsonDocument("$set", new BsonDocument("TeamId", "visible-team")));
        remote.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "viewer", "other-team"));
        using var hidden = JsonDocument.Parse(await remote.GetStringAsync(AlertPath));
        hidden.RootElement.GetProperty("data").GetProperty("rateReliefs").GetArrayLength().ShouldBe(0);
        foreach (var role in new[] { "developer", "viewer" })
        {
            remote.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, role, "visible-team"));
            using var reader = JsonDocument.Parse(await remote.GetStringAsync(AlertPath));
            var feed = reader.RootElement.GetProperty("data");
            feed.GetProperty("canManageRateRelief").GetBoolean().ShouldBeFalse();
            feed.GetProperty("items")[0].GetProperty("id").GetString().ShouldBe(alertId);
            var coverage = feed.GetProperty("rateReliefs").EnumerateArray().Single();
            coverage.GetProperty("appCallerCode").GetString().ShouldBe(Caller);
            coverage.GetProperty("expiresAt").GetDateTime().ShouldBeGreaterThan(DateTime.UtcNow);
            coverage.TryGetProperty("reason", out _).ShouldBeFalse();
            coverage.TryGetProperty("id", out _).ShouldBeFalse();
        }
        remote.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "viewer"));
        (await remote.PostAsJsonAsync(ReliefPath, new { alertId, scope = "tenant", reason = "无权限" }))
            .StatusCode.ShouldBe(HttpStatusCode.Forbidden);
        (await remote.PostAsJsonAsync($"{ReliefPath}/{id}/restore", new { reason = "无权限" }))
            .StatusCode.ShouldBe(HttpStatusCode.Forbidden);

        (await admin.PostAsJsonAsync($"{ReliefPath}/{id}/restore", new { reason = "业务恢复" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(second.GetTestClient(), automatic)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var after = await database.Alerts.Find(new BsonDocument("_id", alertId)).SingleAsync();
        after["Count"].ToInt64().ShouldBe(5);
        database.UpstreamCalls.ShouldBe(4);
        var rejections = await database.RateRejectionsAsync();
        rejections.Count.ShouldBe(3);
        rejections.ShouldAllBe(code => code == (automatic ? "AUTOMATIC_CONSUMPTION_LIMITED" : "GATEWAY_SAFETY_LIMITED"));
        var audits = await database.Data.Database.GetCollection<BsonDocument>("llmgw_operation_audits")
            .Find(new BsonDocument { { "TargetId", id }, { "Success", true } }).ToListAsync();
        audits.Count.ShouldBe(2);
        audits.Select(x => x["Reason"].AsString).ShouldBe(["短期恢复业务", "业务恢复"], ignoreOrder: true);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RateRelief_TenantOnlyOverridesRateChecksAndExpiresWithoutReset(bool explicitRpm)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await using var console = await Console(database);
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        await database.AddCallerAsync(Tenant, explicitRpm ? 1 : null);
        if (explicitRpm)
            await database.Data.Database.GetCollection<LlmGwTenant>("llmgw_tenants")
                .UpdateOneAsync(t => t.Id == Tenant, Builders<LlmGwTenant>.Update.Set(t => t.RateLimitPerMinute, 3));
        await using var app = await Serving(database, new() { ["AppCallerPerHour"] = 1, ["TenantPerHour"] = 3 });
        var gateway = app.GetTestClient();
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var callerAlert = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var callerId = await StartRelief(admin, callerAlert["_id"].AsString, "app-caller");
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var rejections = await database.RateRejectionsAsync();
        rejections.ShouldBe(explicitRpm
            ? new[] { "APP_CALLER_RATE_LIMITED", "TENANT_RATE_LIMITED" }
            : new[] { "GATEWAY_SAFETY_LIMITED", "GATEWAY_SAFETY_LIMITED" }, ignoreOrder: true);
        var blocked = await database.Alerts.Find(new BsonDocument { { "Kind", "blocked" }, { "Scope", "tenant" } }).SingleAsync();
        var alertId = blocked["_id"].AsString;
        (await admin.PostAsJsonAsync(ReliefPath, new { alertId, scope = "app-caller", reason = "无调用方" }))
            .StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await admin.PostAsJsonAsync($"{ReliefPath}/{callerId}/restore", new { reason = "切换范围" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        var id = await StartRelief(admin, alertId, "tenant");
        // A tenant-wide override also covers the viewer's team-scoped caller alert.
        await database.Alerts.UpdateOneAsync(new BsonDocument("_id", callerAlert["_id"]),
            new BsonDocument("$set", new BsonDocument("TeamId", "visible-team")));
        var viewer = console.GetTestClient();
        viewer.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "viewer", "visible-team"));
        using var feed = JsonDocument.Parse(await viewer.GetStringAsync(AlertPath));
        feed.RootElement.GetProperty("data").GetProperty("rateReliefs").EnumerateArray().Single()
            .GetProperty("scope").GetString().ShouldBe("tenant");
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, false, caller: "future-business.first::chat")).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, false, key: "invalid")).IsSuccessStatusCode.ShouldBeFalse();
        var callers = database.Data.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers");
        await callers.UpdateOneAsync(r => r.AppCallerCode == Caller, Builders<GatewayAppCallerRecord>.Update.Set(r => r.MonthlyBudgetUsd, 1m));
        var budget = await Send(gateway, false);
        (await budget.Content.ReadAsStringAsync()).ShouldContain("APP_CALLER_BUDGET_RESERVATION_UNCONFIGURED");
        await callers.UpdateOneAsync(r => r.AppCallerCode == Caller, Builders<GatewayAppCallerRecord>.Update.Unset(r => r.MonthlyBudgetUsd));
        // Force the deadline past without any restore job or reset of the shared counters.
        var overrides = database.Data.Database.GetCollection<BsonDocument>("llmgw_rate_reliefs");
        await overrides.UpdateOneAsync(new BsonDocument("ReliefId", id),
            Builders<BsonDocument>.Update.Set("ExpiresAt", DateTime.UtcNow.AddSeconds(-1)));
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await admin.GetStringAsync(AlertPath)).ShouldNotContain(id);
        var fresh = await StartRelief(admin, alertId, "tenant");
        (await admin.PostAsJsonAsync($"{ReliefPath}/{id}/restore", new { reason = "旧页面" }))
            .StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await admin.GetStringAsync(AlertPath)).ShouldContain(fresh);
        database.UpstreamCalls.ShouldBe(4);
    }

    [Fact]
    public async Task RateRelief_OnlyRecentVisibleBlocksCanBeActivatedOnceAcrossReplicas()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await using var first = await Console(database);
        await using var second = await Console(database);
        var clients = new[] { first.GetTestClient(), second.GetTestClient() };
        var token = await database.TokenAsync(Tenant, "admin");
        foreach (var client in clients)
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        BsonDocument Alert(string id, int days, string kind = "blocked") => new()
        {
            { "_id", id }, { "TenantId", Tenant }, { "Status", "open" }, { "Kind", kind },
            { "Metric", "requests" }, { "Origin", "general" }, { "Scope", "app-caller" },
            { "AppCallerCode", Caller }, { "RequestType", "chat" },
            { "CreatedAt", DateTime.UtcNow.AddDays(-days) }, { "UpdatedAt", DateTime.UtcNow.AddDays(-days) },
            { "WindowStart", DateTime.UtcNow.AddDays(-days) }, { "WindowSeconds", 60 }
        };
        await database.Alerts.InsertManyAsync([
            Alert("recent", 6), Alert("old", 8), Alert("advisory", 1, "warning"),
            Alert("baseline", 1).Set("Metric", "request_rate_baseline"),
            Alert("closed", 1).Set("Status", "closed"), Alert("foreign", 1).Set("TenantId", "elsewhere")
        ]);
        Task<HttpResponseMessage> Start(int replica, string alertId, string reason = "峰值确认")
            => clients[replica].PostAsJsonAsync(ReliefPath, new { alertId, scope = "app-caller", reason });
        foreach (var invisible in new[] { "old", "closed", "foreign" })
        {
            (await Start(0, invisible)).StatusCode.ShouldBe(HttpStatusCode.NotFound);
            var filtered = await clients[0].GetStringAsync(AlertPath + "?alertId=" + invisible);
            filtered.ShouldNotContain($"\"id\":\"{invisible}\"");
        }
        (await Start(0, "advisory")).StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await Start(0, "baseline")).StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await Start(0, "recent", "   ")).StatusCode.ShouldBe(HttpStatusCode.BadRequest);
        (await Start(0, "recent", new string('a', 201))).StatusCode.ShouldBe(HttpStatusCode.BadRequest);

        var started = await Task.WhenAll(Start(0, "recent"), Start(1, "recent"));
        started.Count(r => r.StatusCode == HttpStatusCode.Conflict).ShouldBe(1);
        using var response = JsonDocument.Parse(await started.Single(r => r.StatusCode == HttpStatusCode.OK).Content.ReadAsStringAsync());
        var id = response.RootElement.GetProperty("data").GetProperty("id").GetString()!;
        Task<HttpResponseMessage> Restore(int replica) =>
            clients[replica].PostAsJsonAsync($"{ReliefPath}/{id}/restore", new { reason = "恢复原限流" });
        var restored = await Task.WhenAll(Restore(0), Restore(1));
        restored.Count(r => r.StatusCode == HttpStatusCode.OK).ShouldBe(1);
        restored.Count(r => r.StatusCode == HttpStatusCode.Conflict).ShouldBe(1);
        var replacement = await StartRelief(clients[1], "recent", "app-caller");
        (await Restore(0)).StatusCode.ShouldBe(HttpStatusCode.Conflict);
        (await clients[0].GetStringAsync(AlertPath)).ShouldContain(replacement);
    }

    [Fact]
    public async Task RateRelief_AuditFailureCannotDisableProtection()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await using var console = await Console(database);
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        await database.Data.Database.CreateCollectionAsync("llmgw_operation_audits",
            new CreateCollectionOptions<BsonDocument>
            {
                Validator = new BsonDocument("$jsonSchema", new BsonDocument("required", new BsonArray { "test-only-required-field" }))
            });
        await using var serving = await Serving(database, new() { ["AppCallerPerDay"] = 1 });
        var gateway = serving.GetTestClient();
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var alert = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var denied = await admin.PostAsJsonAsync(ReliefPath,
            new { alertId = alert["_id"].AsString, scope = "tenant", reason = "审计失败" });
        denied.StatusCode.ShouldBe(HttpStatusCode.InternalServerError);
        (await Send(gateway, false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        database.UpstreamCalls.ShouldBe(1);
    }

    [Fact, Trait("Category", "Manual")]
    public async Task SoakRateReliefWithRealDeadline()
    {
        if (Environment.GetEnvironmentVariable("LLMGW_RATE_RELIEF_SOAK") != "1")
            throw new InvalidOperationException("仅在隔离 Mongo 设置 LLMGW_RATE_RELIEF_SOAK=1 后单独运行，约需 15 分钟。");

        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var console = await Console(database);
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        await using var app = await Serving(database, new() { ["AppCallerPerDay"] = 1 });
        var gateway = app.GetTestClient();
        var accepted = 0;
        var rejected = 0;
        async Task Probe(string stage, HttpStatusCode expected)
        {
            using var response = await Send(gateway, false);
            if (response.StatusCode == HttpStatusCode.OK) accepted++;
            if (response.StatusCode == HttpStatusCode.TooManyRequests) rejected++;
            System.Console.WriteLine($"{DateTime.UtcNow:O} {stage} status={(int)response.StatusCode} ok={accepted} blocked={rejected} upstream={database.UpstreamCalls}");
            response.StatusCode.ShouldBe(expected);
            database.UpstreamCalls.ShouldBe(accepted);
        }

        await Probe("initial", HttpStatusCode.OK);
        await Probe("before", HttpStatusCode.TooManyRequests);
        var blocked = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var alertId = blocked["_id"].AsString;
        var first = await StartRelief(admin, alertId, "app-caller");
        await Probe("caller-active", HttpStatusCode.OK);
        (await admin.PostAsJsonAsync($"{ReliefPath}/{first}/restore", new { reason = "手动恢复验证" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        await Probe("restored", HttpStatusCode.TooManyRequests);

        var id = await StartRelief(admin, alertId, "tenant");
        using var feed = JsonDocument.Parse(await admin.GetStringAsync(AlertPath));
        var active = feed.RootElement.GetProperty("data").GetProperty("rateReliefs").EnumerateArray()
            .Single(x => x.GetProperty("id").GetString() == id);
        var until = active.GetProperty("expiresAt").GetDateTime();
        System.Console.WriteLine($"UTC deadline={until:O}");
        while (until - DateTime.UtcNow > TimeSpan.FromSeconds(3))
        {
            await Probe("tenant-active", HttpStatusCode.OK);
            await Task.Delay(TimeSpan.FromMinutes(1));
        }
        var remaining = until.AddSeconds(1) - DateTime.UtcNow;
        if (remaining > TimeSpan.Zero) await Task.Delay(remaining);
        await Probe("expired", HttpStatusCode.TooManyRequests);
        (await admin.GetStringAsync(AlertPath)).ShouldNotContain(id);
    }

    [Fact]
    public async Task WarningIsReadableOnlyThroughAuthenticatedTenantAndTeamScope()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var serving = await Serving(database, new() { ["AppCallerPerHour"] = 2 });
        (await Send(serving.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(serving.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        var warning = await database.Alerts.Find(new BsonDocument { { "Kind", "warning" } }).SingleAsync();
        warning.Contains("QuestionText").ShouldBeFalse();
        warning.Contains("ApiKey").ShouldBeFalse();
        await using var console = await Console(database);
        var client = console.GetTestClient();
        (await client.GetAsync("/gw/logs/consumption-alerts")).StatusCode.ShouldBe(HttpStatusCode.Unauthorized);

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        var response = await client.GetAsync("/gw/logs/consumption-alerts?TenantId=other-tenant");
        response.StatusCode.ShouldBe(HttpStatusCode.OK);
        (await response.Content.ReadAsStringAsync()).ShouldContain(warning["_id"].AsString);

        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync("other-tenant", "admin"));
        (await (await client.GetAsync("/gw/logs/consumption-alerts")).Content.ReadAsStringAsync()).ShouldNotContain(warning["_id"].AsString);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "viewer", "team-other"));
        (await (await client.GetAsync("/gw/logs/consumption-alerts")).Content.ReadAsStringAsync()).ShouldNotContain(warning["_id"].AsString);
        await database.Alerts.UpdateOneAsync(new BsonDocument { { "_id", warning["_id"] } }, new BsonDocument("$set", new BsonDocument("TeamId", "team-other")));
        (await (await client.GetAsync("/gw/logs/consumption-alerts")).Content.ReadAsStringAsync()).ShouldContain(warning["_id"].AsString);
    }

    [Fact]
    public async Task HourlyAlertSupportsBoundedQuotaAndSourceOwnedRetryReceipt()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        const string sourceKey = "resolution-fixture-source-key";
        const string otherKey = "resolution-fixture-other-key";
        foreach (var key in new[] { sourceKey, otherKey })
        {
            var record = new GatewayServiceKeyRecord
            {
                TenantId = Tenant, KeyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant(),
                KeyPrefix = "local-test", SourceSystem = "external", ClientCode = "resolution-fixture", Environment = "test",
                Purpose = "external-platform", AppCallerCodes = [Caller], IngressProtocols = ["openai-compatible"], Scopes = ["invoke"],
            };
            await database.Data.Database.GetCollection<GatewayServiceKeyRecord>("llmgw_service_keys").InsertOneAsync(record);
            await database.Data.Database.GetCollection<GatewayServiceKeyDirectoryRecord>("llmgw_service_key_directory")
                .InsertOneAsync(new GatewayServiceKeyDirectoryRecord { TenantId = Tenant, KeyHash = record.KeyHash, ServiceKeyId = record.Id });
        }

        await using var serving = await Serving(database, new() { ["AutomaticAppCallerPerHour"] = 1 });
        await using var console = await Console(database);
        var caller = serving.GetTestClient();
        var operatorClient = console.GetTestClient();
        var viewer = console.GetTestClient();
        operatorClient.DefaultRequestHeaders.Authorization = new("Bearer", await database.TokenAsync(Tenant, "admin"));
        viewer.DefaultRequestHeaders.Authorization = new("Bearer", await database.TokenAsync(Tenant, "viewer"));
        const string retryPath = "/gw/v1/consumption-retries";

        Task<HttpResponseMessage> SendChat(string runId = "batch-fixture") => Dispatch(HttpMethod.Post, "/v1/chat/completions", sourceKey,
            new { messages = new[] { new { role = "user", content = "synthetic work" } } }, runId, Caller.ToUpperInvariant());

        Task<HttpResponseMessage> Dispatch(HttpMethod method, string path, string key, object? body = null,
            string? runId = null, string? callerCode = Caller)
        {
            var request = new HttpRequestMessage(method, path);
            request.Headers.Add("X-Gateway-Key", key);
            if (callerCode is not null) request.Headers.Add("X-Gateway-App-Caller", callerCode);
            if (runId is not null) request.Headers.Add("X-Gateway-Retry-Run-Id", runId);
            if (body is not null) request.Content = JsonContent.Create(body);
            return caller.SendAsync(request);
        }

        var first = await SendChat();
        first.StatusCode.ShouldBe(HttpStatusCode.OK, await first.Content.ReadAsStringAsync());
        var blocked = await SendChat();
        blocked.StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        blocked.Headers.RetryAfter.ShouldNotBeNull();
        var alert = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var resolution = "/gw/logs/consumption-alerts/" + Uri.EscapeDataString(alert["_id"].AsString) + "/resolution";
        (await viewer.PostAsJsonAsync(resolution, new { action = "retry" })).StatusCode.ShouldBe(HttpStatusCode.Forbidden);
        var initial = await operatorClient.GetStringAsync("/gw/logs/consumption-alerts");
        initial.ShouldContain("\"restoresAt\":");
        initial.ShouldContain("\"available\":1");
        initial.ShouldNotContain("batch-fixture");

        (await operatorClient.PostAsJsonAsync(resolution, new { action = "request-quota", units = 1, reason = "Complete this fixture" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        (await SendChat()).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await operatorClient.PostAsJsonAsync(resolution, new { action = "approve-quota" })).StatusCode.ShouldBe(HttpStatusCode.OK);
        var concurrent = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => SendChat()));
        concurrent.Count(result => result.StatusCode == HttpStatusCode.OK).ShouldBe(1);
        concurrent.Count(result => result.StatusCode == HttpStatusCode.TooManyRequests).ShouldBe(15);
        database.UpstreamCalls.ShouldBe(2);
        var laterWindows = await database.Windows.Find(new BsonDocument { { "Origin", "automatic" }, { "$or", new BsonArray
        {
            new BsonDocument { { "Scope", "app-caller" }, { "WindowSeconds", 86400 } },
            new BsonDocument { { "Scope", "tenant" }, { "WindowSeconds", 3600 } },
        } } }).ToListAsync();
        laterWindows.Count.ShouldBe(2);
        laterWindows.ShouldAllBe(window => window["Count"].ToInt64() == 2);

        (await SendChat("partial-batch")).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        (await operatorClient.PostAsJsonAsync(resolution, new { action = "retry" })).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await operatorClient.PostAsJsonAsync(resolution, new { action = "retry" })).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await (await Dispatch(HttpMethod.Get, retryPath, sourceKey)).Content.ReadAsStringAsync()).ShouldNotContain("batch-fixture");

        var retries = database.Data.Database.GetCollection<BsonDocument>("llmgw_consumption_retries");
        var retry = await retries.Find(new BsonDocument("RunId", "batch-fixture")).SingleAsync();
        // 以隔离库中的已到期窗口验证领取时序，无需等待下一个整点。
        await retries.UpdateOneAsync(new BsonDocument("_id", retry["_id"]),
            Builders<BsonDocument>.Update.Set("ReadyAt", DateTime.UtcNow.AddSeconds(-1)));
        using var available = JsonDocument.Parse(await (await Dispatch(HttpMethod.Get, retryPath, sourceKey, callerCode: null)).Content.ReadAsStringAsync());
        var queued = available.RootElement.GetProperty("items").EnumerateArray().Single();
        queued.GetProperty("id").GetString().ShouldBe(retry["_id"].AsString);
        queued.GetProperty("runId").GetString().ShouldBe("batch-fixture");
        queued.GetProperty("firstBlockedRequestId").GetString().ShouldBe(retry["FirstBlockedRequestId"].AsString);
        queued.GetProperty("expiresAt").GetDateTime().ShouldBe(retry["ExpiresAt"].AsBsonDateTime.ToUniversalTime());
        (await (await Dispatch(HttpMethod.Get, retryPath, otherKey)).Content.ReadAsStringAsync()).ShouldNotContain("batch-fixture");
        var claim = new { id = retry["_id"].AsString, claimId = Guid.NewGuid().ToString("N"), outcome = "claim" };
        var otherClaim = new { claim.id, claimId = Guid.NewGuid().ToString("N"), outcome = "claim" };
        var receipt = new { claim.id, claim.claimId, outcome = "completed", completedCount = 1 };
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, receipt)).StatusCode.ShouldBe(HttpStatusCode.NotFound);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, claim)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, otherClaim)).StatusCode.ShouldBe(HttpStatusCode.NotFound);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, claim)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Dispatch(HttpMethod.Post, retryPath, otherKey, receipt)).StatusCode.ShouldBe(HttpStatusCode.NotFound);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, receipt)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, receipt)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await (await Dispatch(HttpMethod.Get, retryPath, sourceKey)).Content.ReadAsStringAsync()).ShouldNotContain("batch-fixture");
        var partial = await retries.Find(new BsonDocument("RunId", "partial-batch")).SingleAsync();
        await retries.UpdateOneAsync(new BsonDocument("_id", partial["_id"]),
            Builders<BsonDocument>.Update.Set("ReadyAt", DateTime.UtcNow.AddSeconds(-1)));
        var partialClaim = new { id = partial["_id"].AsString, claimId = Guid.NewGuid().ToString("N"), outcome = "claim" };
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, partialClaim)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Dispatch(HttpMethod.Post, retryPath, sourceKey, new { partialClaim.id, partialClaim.claimId, outcome = "failed", completedCount = 2 }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        const string callerTitle = "Synthetic batch automation";
        const string callerOwner = "Fixture owner";
        await database.Data.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers").UpdateOneAsync(
            entry => entry.TenantId == Tenant && entry.AppCallerCode == Caller,
            Builders<GatewayAppCallerRecord>.Update.Set(entry => entry.Title, callerTitle).Set(entry => entry.Owner, callerOwner));
        using var resolved = JsonDocument.Parse(await operatorClient.GetStringAsync("/gw/logs/consumption-alerts"));
        var resolvedAlert = resolved.RootElement.GetProperty("data").GetProperty("items").EnumerateArray()
            .Single(item => item.GetProperty("id").GetString() == alert["_id"].AsString);
        resolvedAlert.GetProperty("appCallerTitle").GetString().ShouldBe(callerTitle);
        resolvedAlert.GetProperty("owner").GetString().ShouldBe(callerOwner);
        var retrySummary = resolvedAlert.GetProperty("retry");
        retrySummary.GetProperty("completed").GetInt32().ShouldBe(1);
        retrySummary.GetProperty("failed").GetInt32().ShouldBe(1);
        retrySummary.GetProperty("completedCount").GetInt32().ShouldBe(1);
        resolvedAlert.GetProperty("quota").GetProperty("used").GetInt32().ShouldBe(1);
    }

    [Theory]
    [InlineData("invoke")]
    [InlineData("stream:invoke")]
    [InlineData("raw:invoke")]
    public async Task RetryControlUsesOriginalInvocationScopeWithoutRecordingBusinessTraffic(string originalScope)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        const string tenant = "retry-cutover-fixture";
        const string path = "/gw/v1/consumption-retries";
        const string key = "resolution-fixture-cutover-key";
        const string readKey = "resolution-fixture-read-only-key";
        await database.TokenAsync(tenant, "admin");
        async Task<GatewayServiceKeyRecord> AddKeyAsync(string secret, string scope)
        {
            var record = new GatewayServiceKeyRecord
            {
                TenantId = tenant, KeyHash = GatewayScopedKeyAuthorizer.Sha256Hex(secret),
                SourceSystem = "map", ClientCode = "resolution-fixture", Environment = "production",
                Purpose = "runtime", AppCallerCodes = [Caller], IngressProtocols = ["openai-compatible"], Scopes = [scope],
            };
            await database.Data.Database.GetCollection<GatewayServiceKeyRecord>("llmgw_service_keys").InsertOneAsync(record);
            await database.Data.Database.GetCollection<GatewayServiceKeyDirectoryRecord>("llmgw_service_key_directory")
                .InsertOneAsync(new GatewayServiceKeyDirectoryRecord { TenantId = tenant, KeyHash = record.KeyHash, ServiceKeyId = record.Id });
            return record;
        }
        var source = await AddKeyAsync(key, originalScope);
        await AddKeyAsync(readKey, "route:read");
        var cutovers = database.Data.Database.GetCollection<BsonDocument>("llmgw_legacy_key_cutovers");
        await cutovers.InsertOneAsync(new BsonDocument
        {
            { "TenantId", tenant }, { "Status", "observing" }, { "SuccessorServiceKeyIds", new BsonArray { source.Id } },
            { "AllowedAppCallerCodes", new BsonArray { Caller } },
            { "RequiredIngressProtocols", new BsonArray { "openai-compatible" } },
            { "SuccessorObservedCount", 0 },
        });
        var retries = database.Data.Database.GetCollection<BsonDocument>("llmgw_consumption_retries");
        var now = DateTime.UtcNow;
        await retries.InsertOneAsync(new BsonDocument
        {
            { "_id", "retry-control-fixture" }, { "TenantId", tenant }, { "AppCallerCode", Caller },
            { "ServiceKeyId", source.Id }, { "RunId", "test-run" }, { "FirstBlockedRequestId", "test-request" },
            { "State", "queued" }, { "ReadyAt", now.AddMinutes(-1) }, { "ExpiresAt", now.AddHours(1) },
        });

        await using var serving = await Serving(database, new());
        using var client = serving.GetTestClient();
        Task<HttpResponseMessage> Dispatch(HttpMethod method, string secret, object? body = null)
        {
            var request = new HttpRequestMessage(method, path);
            request.Headers.Add("X-Gateway-Key", secret);
            request.Headers.Add("X-Gateway-App-Caller", Caller);
            request.Headers.Add("X-Gateway-Source", "map");
            if (body is not null) request.Content = JsonContent.Create(body);
            return client.SendAsync(request);
        }
        (await Dispatch(HttpMethod.Get, readKey)).StatusCode.ShouldBe(HttpStatusCode.Forbidden);
        var poll = await Dispatch(HttpMethod.Get, key);
        poll.StatusCode.ShouldBe(HttpStatusCode.OK);
        (await poll.Content.ReadAsStringAsync()).ShouldContain("test-run");
        var claim = new { id = "retry-control-fixture", claimId = Guid.NewGuid().ToString("N"), outcome = "claim" };
        (await Dispatch(HttpMethod.Post, key, claim)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Dispatch(HttpMethod.Post, key, new { claim.id, claim.claimId, outcome = "completed", completedCount = 1 }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        var cutover = Builders<BsonDocument>.Filter.Eq("TenantId", tenant);
        (await cutovers.Find(cutover).SingleAsync())["SuccessorObservedCount"].AsInt32.ShouldBe(0);

        var authorizer = serving.Services.GetRequiredService<IGatewayScopedKeyAuthorizer>();
        (await authorizer.AuthorizeAsync(key, InternalKey, "map", Caller, "openai-compatible", originalScope,
            null, default)).Allowed.ShouldBeTrue();
        (await cutovers.Find(cutover).SingleAsync())["SuccessorObservedCount"].AsInt32.ShouldBe(1);
        if (originalScope != "invoke")
            (await authorizer.AuthorizeAsync(key, InternalKey, "map", Caller, "openai-compatible", "invoke",
                null, default)).Allowed.ShouldBeFalse();
    }

    [Theory]
    [InlineData("AutomaticAppCallerPerDay", "app-caller", 86400)]
    [InlineData("AutomaticTenantPerHour", "tenant", 3600)]
    [InlineData("budget", "", 0)]
    public async Task LaterGovernanceRejectionDoesNotConsumeApprovedQuota(string laterLimit, string scope, int seconds)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await using var serving = await Serving(database, new() { ["AutomaticAppCallerPerHour"] = 1, [laterLimit] = 1 });
        await using var console = await Console(database);
        var caller = serving.GetTestClient();
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new("Bearer", await database.TokenAsync(Tenant, "admin"));

        (await Send(caller, true)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(caller, true)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        var alert = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var resolution = "/gw/logs/consumption-alerts/" + Uri.EscapeDataString(alert["_id"].AsString) + "/resolution";
        (await admin.PostAsJsonAsync(resolution, new { action = "request-quota", units = 1, reason = "Finish fixture" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        (await admin.PostAsJsonAsync(resolution, new { action = "approve-quota" })).StatusCode.ShouldBe(HttpStatusCode.OK);

        if (laterLimit == "budget")
            await database.Data.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers").UpdateOneAsync(
                callerRecord => callerRecord.TenantId == Tenant && callerRecord.AppCallerCode == Caller,
                Builders<GatewayAppCallerRecord>.Update.Set(callerRecord => callerRecord.MonthlyBudgetUsd, 1m));

        var denied = await Send(caller, true);
        if (laterLimit == "budget")
            (await denied.Content.ReadAsStringAsync()).ShouldContain("APP_CALLER_BUDGET_RESERVATION_UNCONFIGURED");
        else
        {
            denied.StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
            denied.Headers.GetValues("X-LLMGW-Safety-Scope").Single().ShouldBe(scope);
            denied.Headers.GetValues("X-LLMGW-Safety-Window-Seconds").Single().ShouldBe(seconds.ToString());
        }
        var unchanged = await database.Alerts.Find(new BsonDocument("_id", alert["_id"])).SingleAsync();
        unchanged["QuotaUsed"].AsInt32.ShouldBe(0);
        unchanged.GetValue("QuotaReservations", new BsonArray()).AsBsonArray.ShouldBeEmpty();
        database.UpstreamCalls.ShouldBe(1);
    }

    [Fact]
    public async Task ExternalAsrContinuationConsumesApprovedHourlyQuotaOnce()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await using var serving = await Serving(database, new() { ["AutomaticAppCallerPerHour"] = 1 });
        await using var console = await Console(database);
        const string key = "isolated-fixture-asr-key";
        const string caller = "future-business.audio::asr";
        var admin = console.GetTestClient();
        admin.DefaultRequestHeaders.Authorization = new("Bearer", await database.TokenAsync(Tenant, "admin"));
        var serviceKey = new GatewayServiceKeyRecord
        {
            TenantId = Tenant, SourceSystem = "external", ClientCode = "resolution-fixture", Environment = "test",
            Purpose = "external-platform", AppCallerCodes = [caller], IngressProtocols = ["gw-native"], Scopes = ["stream:invoke"],
            KeyHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant(),
        };
        await database.Data.Database.GetCollection<GatewayServiceKeyRecord>("llmgw_service_keys").InsertOneAsync(serviceKey);
        await database.Data.Database.GetCollection<GatewayServiceKeyDirectoryRecord>("llmgw_service_key_directory")
            .InsertOneAsync(new GatewayServiceKeyDirectoryRecord { TenantId = Tenant, KeyHash = serviceKey.KeyHash, ServiceKeyId = serviceKey.Id });
        var authorizer = serving.Services.GetRequiredService<IGatewayScopedKeyAuthorizer>();
        var authorization = await authorizer.AuthorizeAsync(key, "", "external", caller, "gw-native", "stream:invoke", null, default,
            requestPath: "/gw/v1/asr/live");
        authorization.Allowed.ShouldBeTrue(authorization.ErrorCode + ": " + authorization.Detail);
        var admission = serving.Services.GetRequiredService<IGatewayTaskAdmission>();
        var http = new DefaultHttpContext { RequestServices = serving.Services };
        http.Request.Headers["X-Gateway-Key"] = key;
        Task<GatewayTaskAdmissionDecision> ContinueAsync() => admission.ReserveContinuationAsync(http, authorization, caller, default);

        (await ContinueAsync()).Allowed.ShouldBeTrue();
        (await ContinueAsync()).ErrorCode.ShouldBe("AUTOMATIC_CONSUMPTION_LIMITED");
        var alert = await database.Alerts.Find(new BsonDocument("Kind", "blocked")).SingleAsync();
        var resolution = "/gw/logs/consumption-alerts/" + Uri.EscapeDataString(alert["_id"].AsString) + "/resolution";
        (await admin.PostAsJsonAsync(resolution, new { action = "request-quota", units = 1, reason = "Resume fixture recording" }))
            .StatusCode.ShouldBe(HttpStatusCode.OK);
        (await admin.PostAsJsonAsync(resolution, new { action = "approve-quota" })).StatusCode.ShouldBe(HttpStatusCode.OK);

        (await ContinueAsync()).Allowed.ShouldBeTrue();
        (await ContinueAsync()).ErrorCode.ShouldBe("AUTOMATIC_CONSUMPTION_LIMITED");
        var updated = await database.Alerts.Find(new BsonDocument("_id", alert["_id"])).SingleAsync();
        updated["QuotaUsed"].AsInt32.ShouldBe(1);
    }

    [Fact]
    public async Task DynamicBaselineDetectsSharedSpikeWithoutWeakeningFixedLimit()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await SeedDynamicHistory(database);
        var policy = DynamicPolicy();
        await using var first = await Serving(database, new() { ["AppCallerPerHour"] = 8 }, policy);
        await using var second = await Serving(database, new() { ["AppCallerPerHour"] = 8 }, policy);
        var responses = await Task.WhenAll(Enumerable.Range(0, 10).Select(i =>
            Send((i % 2 == 0 ? first : second).GetTestClient(), false)));
        responses.Count(item => item.StatusCode == HttpStatusCode.OK).ShouldBe(8);
        responses.Count(item => item.StatusCode == HttpStatusCode.TooManyRequests).ShouldBe(2);
        database.UpstreamCalls.ShouldBe(8);
        var dynamicAlert = await database.Alerts.Find(new BsonDocument("Metric", "request_rate_baseline")).SingleAsync();
        dynamicAlert["Count"].ToInt64().ShouldBe(10);
        dynamicAlert["Limit"].ToInt32().ShouldBe(6);
        dynamicAlert["ThresholdPercent"].ToInt32().ShouldBe(100, "动态触发线本身已由倍数与最低量确定");
        dynamicAlert["BaselineAverage"].ToDecimal().ShouldBe(2m);
        dynamicAlert["BaselineSamples"].ToInt32().ShouldBe(3);
        dynamicAlert["Kind"].AsString.ShouldBe("warning", "动态检测只预警，固定限制仍是拒绝依据");
        dynamicAlert["Origin"].AsString.ShouldBe("general");
        (await database.Alerts.CountDocumentsAsync(new BsonDocument("Kind", "blocked"))).ShouldBe(1);
        await using var console = await Console(database);
        var client = console.GetTestClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", await database.TokenAsync(Tenant, "admin"));
        var readable = await client.GetAsync("/gw/logs/consumption-alerts");
        (await readable.Content.ReadAsStringAsync()).ShouldContain("request_rate_baseline");
    }

    [Fact]
    public async Task DynamicBaselineAlsoObservesExplicitRatePoliciesAndNeverUsesCurrentOrForeignWindows()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant, rate: 100);
        await database.Data.Database.GetCollection<GatewayTenantGovernanceRecord>("llmgw_tenants")
            .InsertOneAsync(new GatewayTenantGovernanceRecord { Id = Tenant, RateLimitPerMinute = 1000 });
        await SeedDynamicHistory(database);
        await using var app = await Serving(database, new(), DynamicPolicy());
        for (var index = 0; index < 6; index++)
            (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        var alert = await database.Alerts.Find(new BsonDocument("Metric", "request_rate_baseline")).SingleAsync();
        alert["Count"].ToInt64().ShouldBe(6);
        alert["BaselineAverage"].ToDecimal().ShouldBe(2m);
        database.UpstreamCalls.ShouldBe(6);
    }

    [Theory]
    [InlineData("Multiplier", "1")]
    [InlineData("Multiplier", "")]
    [InlineData("MinimumSamples", "99")]
    [InlineData("Enabled", "false")]
    public async Task MissingOrInvalidDynamicPolicyCannotChangeFixedProtection(string field, string value)
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await SeedDynamicHistory(database);
        var policy = DynamicPolicy();
        policy["LlmGateway:MinimumProtection:DynamicRateBaseline:" + field] = value;
        await using var app = await Serving(database, new() { ["AppCallerPerHour"] = 1 }, policy);
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        database.UpstreamCalls.ShouldBe(1);
        (await database.Alerts.CountDocumentsAsync(new BsonDocument("Metric", "request_rate_baseline"))).ShouldBe(0);
    }

    [Fact]
    public async Task DynamicColdStartAndAlertFailureDoNotRelaxFixedLimit()
    {
        await using var database = await DiagnosticDatabase.CreateAsync();
        await database.AddCallerAsync(Tenant);
        await database.Data.Database.CreateCollectionAsync(GatewayMinimumProtectionCoordinator.AlertsCollection,
            new CreateCollectionOptions<BsonDocument>
            {
                Validator = new BsonDocument("$jsonSchema", new BsonDocument("required", new BsonArray { "test-only-required-field" })),
            });
        await using var app = await Serving(database, new() { ["AppCallerPerHour"] = 8 }, DynamicPolicy());
        for (var index = 0; index < 6; index++)
            (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await database.Alerts.CountDocumentsAsync(FilterDefinition<BsonDocument>.Empty)).ShouldBe(0);
        await SeedDynamicHistory(database);
        for (var index = 0; index < 2; index++)
            (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.OK);
        (await Send(app.GetTestClient(), false)).StatusCode.ShouldBe(HttpStatusCode.TooManyRequests);
        database.UpstreamCalls.ShouldBe(8);
        (await database.Alerts.CountDocumentsAsync(FilterDefinition<BsonDocument>.Empty)).ShouldBe(0);
    }

    private static Dictionary<string, string?> DynamicPolicy() => new()
    {
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:Enabled"] = "true",
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:WindowSeconds"] = "3600",
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:SampleWindows"] = "4",
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:MinimumSamples"] = "3",
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:Multiplier"] = "2",
        ["LlmGateway:MinimumProtection:DynamicRateBaseline:MinimumCount"] = "6",
    };

    private static async Task SeedDynamicHistory(DiagnosticDatabase database)
    {
        var now = DateTime.UtcNow;
        var current = new DateTime(now.Ticks - now.Ticks % TimeSpan.TicksPerHour, DateTimeKind.Utc);
        BsonDocument Window(DateTime start, long count, string tenant = Tenant, string origin = "general") => new()
        {
            ["_id"] = Guid.NewGuid().ToString("N"), ["TenantId"] = tenant, ["AppCallerCode"] = Caller,
            ["RequestType"] = "chat", ["Scope"] = "app-caller", ["Origin"] = origin,
            ["WindowSeconds"] = 3600, ["WindowStart"] = start, ["Count"] = count, ["ExpiresAt"] = now.AddDays(1),
        };
        await database.Windows.InsertManyAsync(new[]
        {
            Window(current.AddHours(-1), 2), Window(current.AddHours(-2), 2), Window(current.AddHours(-3), 2),
            Window(current, 10000), Window(current.AddHours(1), 10000), Window(current.AddHours(-5), 10000),
            Window(current.AddHours(-1), 10000, "foreign-tenant"), Window(current.AddHours(-1), 10000, origin: "automatic"),
        });
    }

    private static async Task<HttpResponseMessage> Send(HttpClient client, bool automatic, string deployment = "local-revision", string key = InternalKey, string caller = Caller)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/gw/v1/send")
        {
            Content = JsonContent.Create(new GatewayRequest
            {
                AppCallerCode = caller, ModelType = "chat",
                Context = new GatewayRequestContext { RequestId = Guid.NewGuid().ToString("N"), UserId = "normal-user", SourceSystem = "map" },
            }),
        };
        request.Headers.Add("X-Gateway-Key", key);
        request.Headers.Add("X-Gateway-Source", "map");
        request.Headers.Add(GatewayTaskAdmission.HeaderName, automatic ? AutomaticPermitId : ManualPermitId);
        PlatformExecutionFixture.Headers(request, automatic ? AutomaticPermitId : ManualPermitId);
        if (automatic)
        {
            request.Headers.Add("X-Gateway-Execution-Origin", "automatic");
            request.Headers.Add("X-Gateway-Source-Deployment", deployment);
        }
        return await client.SendAsync(request);
    }

    private static async Task<WebApplication> Serving(DiagnosticDatabase database, Dictionary<string, int> overrides,
        Dictionary<string, string?>? additionalConfiguration = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.ConfigureHttpJsonOptions(options => options.SerializerOptions.PropertyNamingPolicy = null);
        var defaults = new Dictionary<string, string?>();
        foreach (var prefix in new[] { "Tenant", "AppCaller", "AutomaticTenant", "AutomaticAppCaller" })
            foreach (var period in new[] { "PerMinute", "PerHour", "PerDay" })
                defaults["LlmGateway:MinimumProtection:" + prefix + period] = "1000";
        foreach (var (name, value) in overrides) defaults["LlmGateway:MinimumProtection:" + name] = value.ToString();
        builder.Configuration.AddInMemoryCollection(defaults);
        if (additionalConfiguration is not null) builder.Configuration.AddInMemoryCollection(additionalConfiguration);
        builder.Services.AddSingleton(database.Data);
        builder.Services.AddHttpContextAccessor();
        builder.Services.AddSingleton<GatewayMinimumProtectionCoordinator>();
        builder.Services.AddSingleton<GatewayBudgetCoordinator>();
        builder.Services.AddSingleton<IGatewayScopedKeyAuthorizer, GatewayScopedKeyAuthorizer>();
        builder.Services.AddSingleton<IGatewayTaskAdmission, GatewayTaskAdmission>();
        builder.Services.AddSingleton<ILLMRequestContextAccessor, LLMRequestContextAccessor>();
        var gateway = new Mock<PrdAgent.Core.LlmGateway.ILlmGateway>();
        gateway.Setup(g => g.SendAsync(It.IsAny<GatewayRequest>(), It.IsAny<CancellationToken>()))
            .Callback(() => Interlocked.Increment(ref database.UpstreamCalls))
            .ReturnsAsync(new GatewayResponse { Success = true, StatusCode = 200, Content = "counted upstream" });
        builder.Services.AddSingleton(gateway.Object);
        var app = builder.Build();
        app.MapGatewayServingEndpoints(new JsonSerializerOptions(), InternalKey, "local-phase0");
        await app.StartAsync();
        return app;
    }

    private static async Task<WebApplication> Console(DiagnosticDatabase database)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(options =>
            options.TokenValidationParameters = new TokenValidationParameters
            {
                ValidateIssuer = true, ValidIssuer = database.Jwt.Issuer, ValidateAudience = false,
                ValidateLifetime = true, ValidateIssuerSigningKey = true, IssuerSigningKey = database.Jwt.SigningKey,
            });
        builder.Services.AddAuthorization(options => options.AddPolicy("LogsRead", policy =>
            policy.RequireAuthenticatedUser().RequireAssertion(context => TenantAccess.HasPermission(context.User, LlmGwPermissions.LogsRead))));
        var app = builder.Build();
        app.UseAuthentication();
        app.Use(async (http, next) =>
        {
            if (http.User.Identity?.IsAuthenticated == true)
            {
                var access = await TenantAccess.ResolveAsync(http,
                    database.Data.Database.GetCollection<LlmGwUser>("llmgw_console_users"),
                    database.Data.Database.GetCollection<LlmGwMembership>("llmgw_memberships"),
                    database.Data.Database.GetCollection<LlmGwTenant>("llmgw_tenants"),
                    database.Data.Database.GetCollection<LlmGwTeam>("llmgw_teams"), http.RequestAborted);
                access.ShouldNotBeNull();
                http.Items[TenantAccess.ItemKey] = access;
            }
            await next();
        });
        app.UseAuthorization();
        app.MapGatewayConsumptionAlerts(database.Data.Database, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase },
            database.Data.Database, Tenant, GatewayDailySpendAlert.SettingsScope(null, null));
        await app.StartAsync();
        return app;
    }

    private sealed class DiagnosticDatabase : IAsyncDisposable
    {
        public LlmGatewayDataContext Data { get; }
        public IMongoCollection<BsonDocument> Windows => Data.Database.GetCollection<BsonDocument>(GatewayMinimumProtectionCoordinator.WindowsCollection);
        public IMongoCollection<BsonDocument> Alerts => Data.Database.GetCollection<BsonDocument>(GatewayMinimumProtectionCoordinator.AlertsCollection);
        public GwJwt Jwt { get; } = new(new string('x', 64), "phase0-local-test");
        public int UpstreamCalls;
        public async Task<List<string>> RateRejectionsAsync()
        {
            var docs = await Data.Database.GetCollection<BsonDocument>("llmrequestlogs")
                .Find(new BsonDocument { { "TenantId", Tenant }, { "StatusCode", 429 } }).ToListAsync();
            return docs.Select(d => d["Error"].AsString).ToList();
        }
        private readonly MongoClient _client;
        private DiagnosticDatabase(string connection)
        {
            _client = new MongoClient(connection);
            Data = new LlmGatewayDataContext(connection, "phase0_gateway_diagnostic_" + Guid.NewGuid().ToString("N"));
        }
        public static async Task<DiagnosticDatabase> CreateAsync()
        {
            var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION");
            if (string.IsNullOrWhiteSpace(connection))
                throw new InvalidOperationException("必须设置 MONGODB_TEST_CONNECTION 指向隔离诊断 Mongo；此测试不能静默跳过");
            BsonClassMapRegistration.RegisterConventionsOnly();
            var database = new DiagnosticDatabase(connection);
            await database.Data.Database.RunCommandAsync<BsonDocument>(new BsonDocument("ping", 1));
            foreach (var (id, origin) in new[] { (ManualPermitId, TaskExecutionOrigins.Interactive), (AutomaticPermitId, TaskExecutionOrigins.Agent) })
                await database.Data.Database.GetCollection<GatewayTaskPermitRecord>(GatewayTaskPermitRecord.CollectionName).InsertOneAsync(PlatformExecutionFixture.Prepare(new GatewayTaskPermitRecord
                {
                    Id = id, TenantId = Tenant, ActorUserId = "normal-user", SubjectUserIds = ["normal-user"],
                    TriggerCredentialId = "phase0-test-task", Origin = origin, SourceDeployment = "prd-agent:production",
                    SourceTask = "request:minimum-protection-fixture", MaxCalls = GatewayTaskPermitRecord.MaximumCalls, MaxRuns = 1,
                    ExpiresAt = DateTime.UtcNow.AddHours(1),
                    AllowedAppCallerCodes = [Caller, "future-business.first::chat", "future-business.second::chat", "future-business.third::chat"],
                }));
            return database;
        }
        public Task AddCallerAsync(string tenantId, int? rate = null)
            => Data.Database.GetCollection<GatewayAppCallerRecord>("llmgw_app_callers").InsertOneAsync(new GatewayAppCallerRecord
            {
                TenantId = tenantId, AppCallerCode = Caller, RequestType = "chat", Status = "active", RateLimitPerMinute = rate,
            });
        public async Task<string> TokenAsync(string tenantId, string role, string? team = null)
        {
            var tenant = new LlmGwTenant { Id = tenantId, Name = tenantId, IsInternal = tenantId == Tenant };
            await Data.Database.GetCollection<LlmGwTenant>("llmgw_tenants").ReplaceOneAsync(
                x => x.Id == tenantId, tenant, new ReplaceOptions { IsUpsert = true });
            if (team is not null)
                await Data.Database.GetCollection<LlmGwTeam>("llmgw_teams").ReplaceOneAsync(
                    x => x.Id == team, new LlmGwTeam { Id = team, TenantId = tenantId }, new ReplaceOptions { IsUpsert = true });
            var user = new LlmGwUser { Username = "diagnostic-" + role, TenantIds = [tenantId] };
            var membership = new LlmGwMembership { TenantId = tenantId, UserId = user.Id, Role = role, TeamIds = team is null ? [] : [team] };
            await Data.Database.GetCollection<LlmGwUser>("llmgw_console_users").InsertOneAsync(user);
            await Data.Database.GetCollection<LlmGwMembership>("llmgw_memberships").InsertOneAsync(membership);
            return Jwt.Issue(user, tenant, membership).Token;
        }
        public ValueTask DisposeAsync() => new(_client.DropDatabaseAsync(Data.DatabaseName));
    }
}
