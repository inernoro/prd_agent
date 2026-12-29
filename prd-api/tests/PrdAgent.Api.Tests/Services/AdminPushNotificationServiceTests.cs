using System.Net;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class AdminPushNotificationServiceTests
{
    private const string QuotaRawMessage = "上游 AI 服务因额度不足拒绝了本次调用，本次 AI 创作未完成。\n" +
                                           "环境：CDS 预览环境（分支：fix/quota-alert）\n" +
                                           "模型：anthropic/claude-sonnet\n平台：OpenRouter\n" +
                                           "请稍后重试；管理员需要检查服务额度或切换可用配置。诊断信息已保留。";

    [Theory]
    [InlineData("gateway-alert")]
    [InlineData("api-request-log")]
    [InlineData("api-request-alert")]
    public void RequestFailureNotification_MatchesOnlyRequestAlertTopic(string source)
    {
        var notification = new AdminNotification { Source = source, Level = "warning" };
        Assert.True(AdminPushNotificationService.MatchesTopic("api-request-alert", notification));
        Assert.False(AdminPushNotificationService.MatchesTopic("system-alert", notification));
        Assert.True(AdminPushNotificationService.MatchesTopic("system-alert",
            new AdminNotification { Source = "llm-gateway-quota", Level = "error" }));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task GatewayRejectedRequests_ReachPhoneQueue_WithoutBurstOrIndependentLoss()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        var gateway = new LlmGatewayDataContext(testDb.ConnectionString, testDb.DatabaseName);
        var config = new ConfigurationBuilder().AddConfiguration(TestConfiguration)
            .AddInMemoryCollection(new Dictionary<string, string?> { ["LlmGateway:InternalTenantId"] = "test-tenant" }).Build();
        var watchdog = new LlmGatewayIncidentWatchdog(gateway, testDb.Context, new AdminPushDispatchSignal(),
            config, NullLogger<LlmGatewayIncidentWatchdog>.Instance);
        await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription {
            UserId = "u1", TopicKey = "api-request-alert", Enabled = true, ChannelType = "url", Method = "GET",
            UrlTemplate = "https://example.com/push/{{message}}",
        });
        await gateway.LlmRequestLogs.InsertManyAsync(Enumerable.Range(0, 100).Select(i => new LlmRequestLog {
            RequestId = $"entry-{i}", TenantId = "test-tenant", Provider = "gateway-auth", Model = "",
            Path = "/gateway/image-generation", AppCallerCode = "test.image::generation", AppCallerTitle = "配图",
            Status = "failed", StatusCode = 404, Error = "GATEWAY_REQUEST_REJECTED", StartedAt = DateTime.UtcNow,
        }));
        await gateway.LlmRequestLogs.InsertOneAsync(new LlmRequestLog {
            RequestId = "upstream-access", TenantId = "test-tenant", Provider = "test-provider", Model = "image-model",
            AppCallerCode = "test.image::generation", AppCallerTitle = "配图", RequestType = "generation",
            Status = "failed", StatusCode = 401, Error = "Unauthorized IP address", StartedAt = DateTime.UtcNow,
        });
        await watchdog.SweepOnceAsync(default);
        var notices = await testDb.Context.AdminNotifications.Find(_ => true).ToListAsync();
        Assert.Equal(2, notices.Count);
        Assert.All(notices, n => Assert.Equal("error", n.Level));
        var http = new RecordingHttpClientFactory();
        var push = CreateService(testDb.Context, http);
        await push.DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
        Assert.True(receipt.Success);
        Assert.Equal(2, receipt.CoveredNotificationIds.Count);
        Assert.All(notices, n => Assert.Contains(n.Id, receipt.CoveredNotificationIds));
        await watchdog.SweepOnceAsync(default);
        await ExpireRecipientWindowAsync(testDb.Context);
        await CreateService(testDb.Context, http).DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        Assert.Equal(2, await testDb.Context.AdminNotifications.CountDocumentsAsync(_ => true));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task GatewayFailureAfterRecovery_CreatesFreshEpisode_WithoutReplayingOldDelivery()
    {
        await using var db = await AdminPushTestDatabase.TryCreateAsync();
        var gateway = new LlmGatewayDataContext(db.ConnectionString, db.DatabaseName);
        var config = new ConfigurationBuilder().AddConfiguration(TestConfiguration)
            .AddInMemoryCollection(new Dictionary<string, string?> { ["LlmGateway:InternalTenantId"] = "test-tenant" }).Build();
        LlmGatewayIncidentWatchdog Watchdog() => new(gateway, db.Context, new AdminPushDispatchSignal(),
            config, NullLogger<LlmGatewayIncidentWatchdog>.Instance);
        LlmRequestLog Log(string id, string status, DateTime at) => new() {
            RequestId = id, TenantId = "test-tenant", Provider = "test-provider", Model = "image-model",
            AppCallerCode = "test.image::generation", AppCallerTitle = "配图", RequestType = "generation",
            Status = status, StatusCode = status == "failed" ? 502 : 200, StartedAt = at,
        };
        await db.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription {
            UserId = "u1", TopicKey = "api-request-alert", Enabled = true, ChannelType = "url", Method = "GET",
            UrlTemplate = "https://example.com/push/{{message}}",
        });
        await gateway.LlmRequestLogs.InsertOneAsync(Log("first", "failed", DateTime.UtcNow.AddMinutes(-3)));
        await Watchdog().SweepOnceAsync(default);
        var first = await db.Context.AdminNotifications.Find(n => n.Level == "error").SingleAsync();
        var http = new RecordingHttpClientFactory();
        var clock = new PushTestClock();
        AdminPushNotificationService Push() => new(db.Context, http, new AllowAllUrlValidator(), config,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        await Push().DispatchPendingAsync(default);
        Assert.Single(http.Requests);

        await gateway.LlmRequestLogs.InsertOneAsync(Log("recovered", "succeeded", DateTime.UtcNow.AddMinutes(-2)));
        await Watchdog().SweepOnceAsync(default);
        Assert.Equal("closed", (await db.Context.AdminNotifications.Find(n => n.Id == first.Id).SingleAsync()).Status);
        await gateway.LlmRequestLogs.InsertOneAsync(Log("recurrence", "failed", DateTime.UtcNow.AddSeconds(5)));
        await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Watchdog().SweepOnceAsync(default)));
        var errors = await db.Context.AdminNotifications.Find(n => n.Level == "error").ToListAsync();
        Assert.Single(errors);
        var recurrence = Assert.Single(errors.Where(n => n.Status == "open"));
        Assert.Equal(first.Id, recurrence.Id);
        Assert.Equal(first.PushEpisode + 1, recurrence.PushEpisode);
        Assert.Equal(first.Key, recurrence.Key);

        clock.Advance(TimeSpan.FromSeconds(61));
        await Push().DispatchPendingAsync(default);
        Assert.Equal(2, http.Requests.Count); // 同一个接收窗口里，复发也能使用有上限的严重故障名额。
        var budget = await db.Context.Database.GetCollection<MongoDB.Bson.BsonDocument>("admin_push_dispatch_state")
            .Find(_ => true).SingleAsync();
        Assert.All(budget["attemptHistory"].AsBsonArray, attempt => Assert.True(attempt["urgent"].AsBoolean));
        Assert.True(await db.Context.AdminPushDeliveryLogs.Find(n => n.Success
            && n.CoveredNotificationDeliveryKeys.Contains(recurrence.Id + ":episode:" + recurrence.PushEpisode)).AnyAsync());
        await Watchdog().SweepOnceAsync(default);
        await ExpireRecipientWindowAsync(db.Context);
        await Push().DispatchPendingAsync(default);
        Assert.Equal(2, http.Requests.Count);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task HandledGatewayFailure_IsNotReopenedByUnchangedHistoricalLog()
    {
        await using var db = await AdminPushTestDatabase.TryCreateAsync();
        var gateway = new LlmGatewayDataContext(db.ConnectionString, db.DatabaseName);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> {
            ["LlmGateway:InternalTenantId"] = "test-tenant",
        }).Build();
        var watchdog = new LlmGatewayIncidentWatchdog(gateway, db.Context, new AdminPushDispatchSignal(), config,
            NullLogger<LlmGatewayIncidentWatchdog>.Instance);
        await gateway.LlmRequestLogs.InsertOneAsync(new LlmRequestLog {
            RequestId = "old-failure", TenantId = "test-tenant", Provider = "test-provider", Model = "image-model",
            Status = "failed", StatusCode = 502, StartedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        await watchdog.SweepOnceAsync(default);
        await db.Context.AdminNotifications.UpdateManyAsync(_ => true, Builders<AdminNotification>.Update
            .Set(n => n.Status, "closed").Set(n => n.HandledAt, DateTime.UtcNow));
        await watchdog.SweepOnceAsync(default);
        Assert.Equal(1, await db.Context.AdminNotifications.CountDocumentsAsync(_ => true));
        Assert.Equal(0, await db.Context.AdminNotifications.CountDocumentsAsync(n => n.Status == "open"));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task Burst136_AggregatesAtChannel_AndRetainsEveryIndependentRecord()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        var http = new RecordingHttpClientFactory();
        await SeedChannelAsync(testDb.Context);
        var notices = Enumerable.Range(0, 136).Select(i => new AdminNotification {
            Id = $"burst-{i}", Title = $"独立事项{i}", Message = "需要处理", Source = "stable-smoke",
            TargetUserId = "u1", Level = "error", CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        }).ToList();
        await testDb.Context.AdminNotifications.InsertManyAsync(notices);
        var service = CreateService(testDb.Context, http);
        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => CreateService(testDb.Context, http).DispatchPendingAsync(default)));
        await service.DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        Assert.Contains("136", Uri.UnescapeDataString(http.Requests[0].Uri.AbsoluteUri));
        var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
        Assert.Equal(136, receipt.CoveredNotificationIds.Distinct().Count());
        Assert.True(receipt.Success);
        Assert.Equal(136, await testDb.Context.AdminNotifications.CountDocumentsAsync(n => n.Status == "open"));
        await ExpireRecipientWindowAsync(testDb.Context);
        await CreateService(testDb.Context, http).DispatchPendingAsync(default);
        Assert.Single(http.Requests); // 换进程、跨窗口也不能把合并项拆开发完。
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task SequentialFlood_UsesRecipientBudget_AcrossTopics_WithoutLosingIndependentError()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        var http = new RecordingHttpClientFactory();
        var clock = new PushTestClock();
        var service = new AdminPushNotificationService(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        await SeedChannelAsync(testDb.Context);
        await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription {
            UserId = "u1", TopicKey = "api-request-alert", Enabled = true, ChannelType = "url",
            UrlTemplate = "https://example.com/push/{{message}}", Method = "GET",
        });
        for (var i = 0; i < 100; i++)
        {
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
                Id = $"sequence-{i}", Title = "检查报告", Message = "需要查看", Source = "stable-smoke", Level = "error",
                TargetUserId = "u1", CreatedAt = DateTime.UtcNow.AddMinutes(-1),
            });
            await service.DispatchPendingAsync(default);
        }
        Assert.Single(http.Requests);
        clock.Advance(TimeSpan.FromSeconds(60));
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Id = "independent", Title = "新的接口故障", Source = "api-request-alert", Level = "error",
            TargetUserId = "u1", CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        await service.DispatchPendingAsync(default);
        Assert.Equal(2, http.Requests.Count);
        var receipts = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).ToListAsync();
        Assert.Contains("independent", receipts.SelectMany(x => x.CoveredNotificationIds));
        Assert.Equal(101, receipts.SelectMany(x => x.CoveredNotificationIds).Distinct().Count());
        await ExpireRecipientWindowAsync(testDb.Context);
        await service.DispatchPendingAsync(default);
        Assert.Equal(2, http.Requests.Count);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task UnconfirmedSend_IsRecorded_AndNotBlindlyReplayedAfterRestart()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Id = "uncertain", Level = "error", Source = "stable-smoke", Title = "检查异常", TargetUserId = "u1",
            CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        var http = new ThrowingHttpClientFactory();
        var configuration = new ConfigurationBuilder().AddConfiguration(TestConfiguration)
            .AddInMemoryCollection(new Dictionary<string,string?> { ["AdminPush:AggregationSeconds"] = "0" }).Build();
        var service = new AdminPushNotificationService(testDb.Context, http, new AllowAllUrlValidator(), configuration,
            NullLogger<AdminPushNotificationService>.Instance, audience: AllowedAudience);
        await service.DispatchPendingAsync(default);
        await ExpireRecipientWindowAsync(testDb.Context);
        await service.DispatchPendingAsync(default);
        Assert.Equal(1, http.Calls);
        var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
        Assert.False(receipt.Success);
        Assert.Equal("unconfirmed", receipt.DeliveryState);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ManualChannelTest_CannotBypassRecipientBudget()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        var http = new RecordingHttpClientFactory();
        var service = CreateService(testDb.Context, http);
        var request = new AdminPushSubscriptionUpsertRequest {
            TopicKey = "system-alert", ChannelType = "url", Method = "GET", UrlTemplate = "https://example.com/test",
        };
        await service.SendTestAsync("u1", request, default);
        await Assert.ThrowsAsync<InvalidOperationException>(() => service.SendTestAsync("u1", request, default));
        Assert.Single(http.Requests);
        await service.SendTestAsync("u2", request, default);
        Assert.Equal(2, http.Requests.Count); // 不影响其他收件人。
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DeliveredRows_DoNotHideOlderIndependentPendingMessage()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        var http = new RecordingHttpClientFactory();
        await SeedChannelAsync(testDb.Context);
        var notices = Enumerable.Range(0, 250).Select(i => new AdminNotification {
            Id = $"already-{i}", Level = "warning", Source = "stable-smoke", TargetUserId = "u1", Title = "历史报告",
            CreatedAt = DateTime.UtcNow.AddSeconds(-i),
        }).ToList();
        await testDb.Context.AdminNotifications.InsertManyAsync(notices);
        await testDb.Context.AdminPushDeliveryLogs.InsertManyAsync(notices.Select(n => new AdminPushDeliveryLog {
            UserId = "u1", TopicKey = "system-alert", NotificationId = n.Id, Success = true,
        }));
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Id = "older-pending", Level = "warning", Source = "stable-smoke", TargetUserId = "u1", Title = "未处理独立事项",
            CreatedAt = DateTime.UtcNow.AddDays(-1),
        });
        await CreateService(testDb.Context, http).DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        Assert.True(await testDb.Context.AdminPushDeliveryLogs.Find(l => l.NotificationId == "older-pending" && l.Success).AnyAsync());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DefaultAggregationWindow_WaitsBeforeSending_ThenMergesBurst()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        var http = new RecordingHttpClientFactory();
        var clock = new PushTestClock();
        var service = new AdminPushNotificationService(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        await testDb.Context.AdminNotifications.InsertManyAsync(Enumerable.Range(0, 100).Select(i => new AdminNotification {
            Id = $"quiet-{i}", Level = "warning", Source = "stable-smoke", TargetUserId = "u1", Title = "检查结果", CreatedAt = clock.GetUtcNow().UtcDateTime,
        }));
        await service.DispatchPendingAsync(default);
        Assert.Empty(http.Requests);
        clock.Advance(TimeSpan.FromSeconds(16));
        await service.DispatchPendingAsync(default);
        Assert.Single(http.Requests);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task NewUrgentFault_BypassesExhaustedNormalBudget_ButSameSourceIndependentKeysAreBounded()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        var clock = new PushTestClock(); var http = new RecordingHttpClientFactory();
        AdminPushNotificationService Service() => new(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        async Task Add(string key, string level) => await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Key = key, Source = "stable-smoke", TargetUserId = "u1", Level = level, Title = key,
            CreatedAt = clock.GetUtcNow().UtcDateTime.AddSeconds(-20),
        });
        await Add("normal1", "warning"); await Service().DispatchPendingAsync(default);
        clock.Advance(TimeSpan.FromSeconds(60));
        await Add("normal2", "warning"); await Service().DispatchPendingAsync(default);
        Assert.Equal(2, http.Requests.Count);
        await Add("severe1", "error"); await Service().DispatchPendingAsync(default);
        Assert.Equal(3, http.Requests.Count); // 严重故障不等普通五分钟窗口。
        await Add("severe2", "error"); await Service().DispatchPendingAsync(default);
        Assert.Equal(3, http.Requests.Count);
        clock.Advance(TimeSpan.FromSeconds(60)); await Service().DispatchPendingAsync(default);
        Assert.Equal(4, http.Requests.Count); // 同来源另一根因不被来源级去重吞掉。
        await Add("severe1", "error");
        clock.Advance(TimeSpan.FromSeconds(60)); await Service().DispatchPendingAsync(default);
        Assert.Equal(4, http.Requests.Count); // 随机通知编号、服务重建不能让同根因重新插队。
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task UrgentStorm_UsesFiveBatchesPerWindow_AndRetainsEveryPendingIncident(bool stableKeys)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        var clock = new PushTestClock(); var http = new RecordingHttpClientFactory();
        var service = new AdminPushNotificationService(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        for (var i = 0; i < 60; i++)
        {
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
                Key = stableKeys ? "root-" + i : null, Source = stableKeys ? "stable-smoke" : "workflow-agent", TargetUserId = "u1", Level = "error", Title = "独立故障 " + i,
                CreatedAt = clock.GetUtcNow().UtcDateTime,
            });
            await service.DispatchPendingAsync(default);
            clock.Advance(TimeSpan.FromSeconds(5));
        }
        Assert.Equal(5, http.Requests.Count);
        Assert.Equal(60, await testDb.Context.AdminNotifications.CountDocumentsAsync(n => n.Status == "open"));
        await service.DispatchPendingAsync(default);
        Assert.Equal(6, http.Requests.Count);
        var receipts = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).ToListAsync();
        Assert.Equal(60, receipts.SelectMany(r => r.CoveredNotificationIds).Distinct().Count());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task KeylessWorkflowFaults_RemainIndependent_AfterNormalBudgetIsExhausted()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        var clock = new PushTestClock(); var http = new RecordingHttpClientFactory();
        AdminPushNotificationService Service() => new(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        async Task Add(string id, string level) => await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Id = id, Source = "workflow-agent", TargetUserId = "u1", Level = level, Title = id,
            CreatedAt = clock.GetUtcNow().UtcDateTime.AddSeconds(-20),
        });
        await Add("ordinary-a", "warning"); await Service().DispatchPendingAsync(default);
        clock.Advance(TimeSpan.FromMinutes(1));
        await Add("ordinary-b", "warning"); await Service().DispatchPendingAsync(default);
        await Add("workflow-a", "error"); await Service().DispatchPendingAsync(default);
        Assert.Equal(3, http.Requests.Count);
        clock.Advance(TimeSpan.FromMinutes(1));
        await Add("workflow-b", "error"); await Service().DispatchPendingAsync(default);
        Assert.Equal(4, http.Requests.Count);
        await Service().DispatchPendingAsync(default);
        Assert.Equal(4, http.Requests.Count); // 重启派发器不重复投递同一持久化通知。
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task OrdinaryBacklogBeyondPage_CannotHideImmediateUrgentFault()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        var clock = new PushTestClock(); var http = new RecordingHttpClientFactory();
        var service = new AdminPushNotificationService(testDb.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, clock, audience: AllowedAudience);
        await testDb.Context.AdminNotifications.InsertManyAsync(Enumerable.Range(0, 1100).Select(i => new AdminNotification {
            Key = "ordinary-" + i, Source = "stable-smoke", TargetUserId = "u1", Level = "warning", Title = "普通变化",
            CreatedAt = clock.GetUtcNow().UtcDateTime,
        }));
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Id = "urgent-new", Key = "root-new", Source = "stable-smoke", TargetUserId = "u1", Level = "error", Title = "严重独立故障",
            CreatedAt = clock.GetUtcNow().UtcDateTime,
        });
        await service.DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
        Assert.Contains("urgent-new", receipt.CoveredNotificationIds);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task InvalidChannel_IsRecordedAsDefiniteFailure_WithoutHttpSend()
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(testDb.Context);
        await testDb.Context.AdminPushSubscriptions.UpdateManyAsync(_ => true,
            Builders<AdminPushSubscription>.Update.Set(x => x.UrlTemplate, ""));
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Source = "stable-smoke", TargetUserId = "u1", Level = "error", Title = "检查失败",
            CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        var http = new RecordingHttpClientFactory();
        await CreateService(testDb.Context, http).DispatchPendingAsync(default);
        Assert.Empty(http.Requests);
        var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
        Assert.False(receipt.Success);
        Assert.Equal("failed", receipt.DeliveryState);
    }

    private sealed class PushTestClock : TimeProvider
    {
        private DateTimeOffset _now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan interval) => _now += interval;
    }

    private static Task SeedChannelAsync(MongoDbContext db) => db.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription {
        UserId = "u1", TopicKey = "system-alert", Enabled = true, ChannelType = "url", Method = "GET",
        UrlTemplate = "https://example.com/push/{{message}}",
    });

    private static Task ExpireRecipientWindowAsync(MongoDbContext db) => db.Database
        .GetCollection<MongoDB.Bson.BsonDocument>("admin_push_dispatch_state")
        .UpdateManyAsync(FilterDefinition<MongoDB.Bson.BsonDocument>.Empty,
            new MongoDB.Bson.BsonDocument("$set", new MongoDB.Bson.BsonDocument { { "lastAttemptAt", DateTime.UtcNow.AddMinutes(-6) }, { "attemptHistory", new MongoDB.Bson.BsonArray() } }));

    private sealed class ThrowingHttpClientFactory : IHttpClientFactory
    {
        public int Calls;
        public HttpClient CreateClient(string name) => new(new Handler(this));
        private sealed class Handler(ThrowingHttpClientFactory owner) : HttpMessageHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            { owner.Calls++; throw new TaskCanceledException("投递响应超时"); }
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_DeliversOpenNotificationOnce()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "url",
                Method = "GET",
                UrlTemplate = "https://example.com/push/{{message}}",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n1",
                Key = "k1",
                Title = "缺陷提醒",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);
            await service.DispatchPendingAsync(CancellationToken.None);

            Assert.Single(http.Requests);
            Assert.Equal("https://example.com/push/%E9%9C%80%E8%A6%81%E5%A4%84%E7%90%86", http.Requests[0].Uri.AbsoluteUri);
            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => true).ToListAsync();
            Assert.Single(logs);
            Assert.True(logs[0].Success);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_RetriesAfterOldFailedDelivery()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            var subscription = new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "url",
                Method = "GET",
                UrlTemplate = "https://example.com/push/{{notificationId}}",
            };
            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(subscription);
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n1",
                Key = "k1",
                Title = "缺陷提醒",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                CreatedAt = DateTime.UtcNow,
            });
            await testDb.Context.AdminPushDeliveryLogs.InsertOneAsync(new AdminPushDeliveryLog
            {
                UserId = "u1",
                SubscriptionId = subscription.Id,
                TopicKey = "defect-management",
                NotificationId = "n1",
                ChannelType = "url",
                Method = "GET",
                RequestUrl = "https://example.com/push/n1",
                Success = false,
                CreatedAt = DateTime.UtcNow.AddMinutes(-11),
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            Assert.Single(http.Requests);
            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => x.NotificationId == "n1").ToListAsync();
            Assert.Equal(2, logs.Count);
            Assert.Contains(logs, x => x.Success);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task SendTestAsync_BarkQueryUsesPlainPlaceholderValues()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            var result = await service.SendTestAsync("u1", new AdminPushSubscriptionUpsertRequest
            {
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "bark",
                BarkKey = "test-key",
                BarkServerUrl = "https://example.com",
                BarkGroup = "MAP System-{{appname}}",
                BarkIcon = "{{source}}",
                BarkUrlTemplate = "https://example.com/open?from={{source}}",
            }, CancellationToken.None);

            Assert.True(result.Success);
            var request = Assert.Single(http.Requests);
            var query = QueryHelpers.ParseQuery(request.Uri.Query);
            Assert.Equal("MAP System-缺陷管理", query["group"]);
            Assert.Equal("defect-agent", query["icon"]);
            Assert.Equal("https://example.com/open?from=defect-agent", query["url"]);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_BarkUsesNotificationImageAttachment()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "bark",
                BarkKey = "test-key",
                BarkServerUrl = "https://example.com",
                BarkImageTemplate = "{{imageUrl}}",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n1",
                Key = "k1",
                Title = "缺陷提醒",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                Attachments =
                [
                    new NotificationAttachment
                    {
                        Name = "snapshot.png",
                        Url = "https://example.com/defect-image.png",
                        MimeType = "image/png",
                    },
                ],
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            var request = Assert.Single(http.Requests);
            var query = QueryHelpers.ParseQuery(request.Uri.Query);
            Assert.Equal("https://example.com/defect-image.png", query["image"]);
            Assert.Equal("https://admin-push-bark-protocol-codex-prd-agent.miduo.org/api/public/admin-push/resources/defect-management/icon.svg", query["icon"]);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_BarkExpandsRelativeActionUrlToPublicUrl()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "bark",
                BarkKey = "test-key",
                BarkServerUrl = "https://example.com",
                BarkGroup = "MAP System-{{appname}}",
                BarkUrlTemplate = "{{actionUrl}}",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-action",
                Key = "k-action",
                Title = "收到新缺陷：DEF-1",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                ActionUrl = "/defect-agent?id=abc123",
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            var request = Assert.Single(http.Requests);
            var query = QueryHelpers.ParseQuery(request.Uri.Query);
            Assert.Equal("https://admin-push-bark-protocol-codex-prd-agent.miduo.org/defect-agent?id=abc123", query["url"]);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_BarkDerivesPreviewActionUrlFromBranchEnvironment()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory();
            var configuration = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["AGENT_WORKSPACE_GIT_REF"] = "codex/admin-push-bark-protocol",
                    ["AGENT_WORKSPACE_GITHUB_REPOSITORY"] = "inernoro/prd_agent",
                    ["CDS_PREVIEW_DOMAIN"] = "miduo.org",
                })
                .Build();
            var service = CreateService(testDb.Context, http, configuration);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                UseDefaultProfile = false,
                ChannelType = "bark",
                Method = "GET",
                BarkKey = "key",
                BarkServerUrl = "https://example.com",
                BarkUrlTemplate = "{{actionUrl}}",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-derived-action",
                Key = "k-derived-action",
                Title = "收到新缺陷：DEF-2",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                ActionUrl = "/defect-agent?id=derived123",
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            var request = Assert.Single(http.Requests);
            var query = QueryHelpers.ParseQuery(request.Uri.Query);
            Assert.Equal("https://admin-push-bark-protocol-codex-prd-agent.miduo.org/defect-agent?id=derived123", query["url"]);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_BarkDoesNotDeriveMainPreviewUrlWithoutPreviewEnvironment()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory();
            var service = CreateService(testDb.Context, http, EmptyConfiguration);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                UseDefaultProfile = false,
                ChannelType = "bark",
                Method = "GET",
                BarkKey = "key",
                BarkServerUrl = "https://example.com",
                BarkUrlTemplate = "{{actionUrl}}",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-no-preview-action",
                Key = "k-no-preview-action",
                Title = "收到新缺陷：DEF-3",
                Message = "需要处理",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                ActionUrl = "/defect-agent?id=no-preview",
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            var request = Assert.Single(http.Requests);
            var query = QueryHelpers.ParseQuery(request.Uri.Query);
            Assert.Equal("/defect-agent?id=no-preview", query["url"]);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_DoesNotPushDefectReminderNotifications()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "url",
                Method = "GET",
                UrlTemplate = "https://example.com/push/{{title}}/{{message}}",
            });
            await testDb.Context.AdminNotifications.InsertManyAsync(
            [
                new AdminNotification
                {
                    Id = "n1",
                    Key = "defect-submitted:n1",
                    Title = "收到新缺陷：DEF-2026-0106",
                    Message = "用户提交了带截图的新缺陷",
                    Source = "defect-agent",
                    Status = "open",
                    TargetUserId = "u1",
                    CreatedAt = DateTime.UtcNow,
                },
                new AdminNotification
                {
                    Id = "n2",
                    Key = "defect-escalation:n2",
                    Title = "缺陷催办：DEF-2026-0082",
                    Message = "缺陷「产品方案文档中截图这里实际上是有个图片的，但是在这里不显示」已超时 2185 小时未处理，请尽快跟进",
                    Source = "defect-agent",
                    Status = "open",
                    TargetUserId = "u1",
                    CreatedAt = DateTime.UtcNow.AddSeconds(1),
                },
            ]);

            await service.DispatchPendingAsync(CancellationToken.None);

            var request = Assert.Single(http.Requests);
            Assert.Contains("DEF-2026-0106", WebUtility.UrlDecode(request.Uri.AbsoluteUri), StringComparison.Ordinal);
            Assert.DoesNotContain("DEF-2026-0082", WebUtility.UrlDecode(request.Uri.AbsoluteUri), StringComparison.Ordinal);

            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => true).ToListAsync();
            Assert.Single(logs);
            Assert.Equal("n1", logs[0].NotificationId);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_DoesNotRouteGenericFeedbackSourceToUserVoice()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "u1",
                TopicKey = "user-voice",
                Enabled = true,
                ChannelType = "bark",
                BarkKey = "test-key",
                BarkServerUrl = "https://example.com",
            });
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-feedback-noise",
                Key = "feedback-noise",
                Title = "反馈状态变化",
                Message = "这不是用户之声",
                Source = "message-feedback",
                Status = "open",
                TargetUserId = "u1",
                CreatedAt = DateTime.UtcNow,
            });

            await service.DispatchPendingAsync(CancellationToken.None);

            Assert.Empty(http.Requests);
            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => true).ToListAsync();
            Assert.Empty(logs);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task UpsertSubscriptionAsync_SkipsExistingBacklogWhenEnablingTopic()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);
            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-old",
                Key = "old-defect",
                Title = "旧缺陷",
                Message = "订阅开启前的旧通知",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                CreatedAt = DateTime.UtcNow.AddMinutes(-10),
            });

            await service.UpsertSubscriptionAsync("u1", new AdminPushSubscriptionUpsertRequest
            {
                TopicKey = "defect-management",
                Enabled = true,
                UseDefaultProfile = false,
                ChannelType = "bark",
                Method = "GET",
                BarkKey = "test-key",
                BarkServerUrl = "https://example.com",
            }, CancellationToken.None);

            await service.DispatchPendingAsync(CancellationToken.None);
            Assert.Empty(http.Requests);

            await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
            {
                Id = "n-new",
                Key = "new-defect",
                Title = "新缺陷",
                Message = "订阅开启后的新通知",
                Source = "defect-agent",
                Status = "open",
                TargetUserId = "u1",
                CreatedAt = DateTime.UtcNow,
            });
            await service.DispatchPendingAsync(CancellationToken.None);

            Assert.Single(http.Requests);
            Assert.Contains("订阅开启后的新通知", WebUtility.UrlDecode(http.Requests[0].Uri.AbsoluteUri), StringComparison.Ordinal);
            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => true).ToListAsync();
            Assert.Contains(logs, x => x.NotificationId == "n-old" && x.Method == "BASELINE" && x.Success);
            Assert.Contains(logs, x => x.NotificationId == "n-new" && x.Success);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DispatchPendingAsync_RoutesUserVoiceAndApiAlertsToDedicatedTopics()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var service = CreateService(testDb.Context, http);

            await testDb.Context.AdminPushSubscriptions.InsertManyAsync(
            [
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "user-voice",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                },
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "api-request-alert",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                },
            ]);
            await testDb.Context.AdminNotifications.InsertManyAsync(
            [
                new AdminNotification
                {
                    Id = "n1",
                    Key = "voice-1",
                    Title = "用户之声",
                    Message = "用户反馈关键路径有阻塞",
                    Source = "user-voice",
                    Status = "open",
                    TargetUserId = "u1",
                    CreatedAt = DateTime.UtcNow,
                },
                new AdminNotification
                {
                    Id = "n2",
                    Key = "api-1",
                    Title = "API 请求问题",
                    Message = "接口错误率超过阈值",
                    Source = "api-request-alert",
                    Status = "open",
                    TargetUserId = "u1",
                    CreatedAt = DateTime.UtcNow,
                },
            ]);

            await service.DispatchPendingAsync(CancellationToken.None);

            Assert.Single(http.Requests);
            var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
            Assert.Equal(new[] { "n1", "n2" }, receipt.CoveredNotificationIds.OrderBy(x => x));
            Assert.Contains("/resources/system-alert/icon.svg", QueryHelpers.ParseQuery(http.Requests[0].Uri.Query)["icon"].ToString());
            Assert.Equal(2, await testDb.Context.AdminNotifications.CountDocumentsAsync(n => n.Status == "open"));
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task EventService_CreatesInfrastructureEventsForDedicatedPushTopics()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var http = new RecordingHttpClientFactory(HttpStatusCode.OK);
            var push = CreateService(testDb.Context, http);
            var events = new AdminNotificationEventService(
                testDb.Context,
                new AdminPushDispatchSignal(),
                NullLogger<AdminNotificationEventService>.Instance);
            await testDb.Context.Users.InsertOneAsync(new User
            {
                UserId = "u1",
                Username = "notification-target",
                DisplayName = "通知目标",
                Status = UserStatus.Active,
                UserType = UserType.Human,
            });

            await testDb.Context.AdminPushSubscriptions.InsertManyAsync(
            [
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "admin-message",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                    BarkGroup = "MAP System-{{appname}}",
                    BarkIcon = "{{iconUrl}}",
                },
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "user-voice",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                    BarkGroup = "MAP System-{{appname}}",
                    BarkIcon = "{{iconUrl}}",
                },
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "api-request-alert",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                    BarkGroup = "MAP System-{{appname}}",
                    BarkIcon = "{{iconUrl}}",
                },
                new AdminPushSubscription
                {
                    UserId = "u1",
                    TopicKey = "system-alert",
                    Enabled = true,
                    ChannelType = "bark",
                    BarkKey = "test-key",
                    BarkServerUrl = "https://example.com",
                    BarkGroup = "MAP System-{{appname}}",
                    BarkIcon = "{{iconUrl}}",
                },
            ]);

            var imageUrl = "https://example.com/voice-snapshot.png";
            await events.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "server-expiry",
                Title = "服务器到期提醒",
                Message = "测试服务器将在 7 天后到期",
                Level = "warning",
                TargetUserId = "u1",
                DedupKey = "server-1",
            }, "admin", CancellationToken.None);
            await events.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "user-voice",
                Title = "用户之声",
                Message = "用户反馈关键路径有阻塞",
                Level = "info",
                TargetUserId = "u1",
                DedupKey = "voice-1",
                Attachments =
                [
                    new AdminNotificationEventAttachmentRequest
                    {
                        Name = "snapshot.png",
                        Url = imageUrl,
                        MimeType = "image/png",
                    },
                ],
            }, "admin", CancellationToken.None);
            await events.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "api-request-alert",
                Title = "API 请求问题",
                Message = "接口错误率超过阈值",
                Level = "error",
                TargetUserId = "u1",
                DedupKey = "api-1",
            }, "admin", CancellationToken.None);
            await events.CreateAsync(new AdminNotificationEventRequest
            {
                Source = "platform-key-integrity",
                Title = "系统预警",
                Message = "平台密钥配置需要检查",
                Level = "warning",
                TargetUserId = "u1",
                DedupKey = "system-1",
            }, "admin", CancellationToken.None);

            var createdNotifications = await testDb.Context.AdminNotifications.Find(x => x.TargetUserId == "u1").ToListAsync();
            Assert.Equal(4, createdNotifications.Count);
            Assert.All(createdNotifications, x => Assert.Equal(AdminNotificationSections.Admin, x.Section));

            await push.DispatchPendingAsync(CancellationToken.None);

            Assert.Single(http.Requests);
            var receipt = await testDb.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync();
            Assert.Equal(4, receipt.CoveredNotificationIds.Count);
            Assert.Equal(imageUrl, createdNotifications.Single(n => n.Source == "user-voice").Attachments![0].Url);
            Assert.Contains("panel%3Dnotifications", http.Requests[0].Uri.Query);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task EventService_RejectsUnavailableTargetUserBeforePersisting()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var events = new AdminNotificationEventService(
                testDb.Context,
                new AdminPushDispatchSignal(),
                NullLogger<AdminNotificationEventService>.Instance);

            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => events.CreateAsync(
                new AdminNotificationEventRequest
                {
                    Source = "stable-smoke",
                    Title = "稳定冒烟失败",
                    TargetUserId = "deleted-user",
                    DedupKey = "run-1:case-1",
                },
                "admin",
                CancellationToken.None));

            Assert.Contains("目标用户不存在或不可用", error.Message);
            Assert.Equal(0, await testDb.Context.AdminNotifications.CountDocumentsAsync(_ => true));
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task NotificationsController_HandleAll_ShouldOnlyHandleCurrentUserVisibleNotifications()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var now = DateTime.UtcNow;
            await testDb.Context.AdminNotifications.InsertManyAsync(
            [
                new AdminNotification
                {
                    Id = "n-u1",
                    Title = "当前用户通知",
                    Source = "defect-agent",
                    Status = "open",
                    TargetUserId = "u1",
                    CreatedAt = now,
                    UpdatedAt = now,
                },
                new AdminNotification
                {
                    Id = "n-u2",
                    Title = "其他用户通知",
                    Source = "defect-agent",
                    Status = "open",
                    TargetUserId = "u2",
                    CreatedAt = now,
                    UpdatedAt = now,
                },
            ]);

            var controller = CreateNotificationsController(testDb.Context, "u1");

            await controller.HandleAll(CancellationToken.None);

            var currentUser = await testDb.Context.AdminNotifications.Find(x => x.Id == "n-u1").FirstAsync();
            var otherUser = await testDb.Context.AdminNotifications.Find(x => x.Id == "n-u2").FirstAsync();
            Assert.Equal("handled", currentUser.Status);
            Assert.NotNull(currentUser.HandledAt);
            Assert.Equal("open", otherUser.Status);
            Assert.Null(otherUser.HandledAt);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task NotificationsController_StableSmoke_ShouldResolveConfiguredTargetUsername()
    {
        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            await testDb.Context.Users.InsertOneAsync(new User
            {
                UserId = "admin-user-id",
                Username = "admin",
                DisplayName = "管理员",
                Status = UserStatus.Active,
                UserType = UserType.Human,
            });
            var controller = CreateNotificationsController(testDb.Context, "stable-smoke-user", stableSmoke: true);

            var result = await controller.CreateEvent(new AdminNotificationEventRequest
            {
                Source = "stable-smoke",
                Title = "稳定冒烟失败",
                TargetUsername = "admin",
                DedupKey = "run-target-username",
            }, CancellationToken.None);

            Assert.IsType<OkObjectResult>(result);
            var notification = await testDb.Context.AdminNotifications.Find(_ => true).SingleAsync();
            Assert.Equal("admin-user-id", notification.TargetUserId);
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    [Fact]
    public void NotificationsController_QuotaHistory_ShouldHideProviderDiagnostics()
    {
        var presentation = NotificationsController.ToUserReadablePresentation(new AdminNotification
        {
            Title = "上游信息",
            Message = "Key limit exceeded at openrouter.ai/keys/abc",
            Source = "llm-gateway-quota",
        });

        Assert.Equal("AI 创作服务需要管理员处理", presentation.Title);
        Assert.Contains("结果和当前状态尚未确认", presentation.Message);
        Assert.Contains("管理员需要检查", presentation.Message);
        Assert.DoesNotContain("Key limit exceeded", presentation.Message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("openrouter", presentation.Message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("/keys/", presentation.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("unknown", "unknown")]
    [InlineData("unknown", null)]
    [InlineData(null, "unknown")]
    public void Review_ModernUnknownQuotaWithoutIdentity_IsNotMisrepresentedAsHistory(string? incidentState, string? outcome)
    {
        var notification = new AdminNotification {
            Source = "llm-gateway-quota", IncidentState = incidentState, RequestOutcome = outcome,
            Title = "上游额度不足（对象尚未确认）", Message = "上游拒绝了一次调用，整次请求结果尚未确认。",
        };
        var presentation = NotificationsController.ToUserReadablePresentation(notification);
        Assert.Equal(notification.Title, presentation.Title);
        Assert.Equal(notification.Message, presentation.Message);
        Assert.DoesNotContain("历史", presentation.Message);
        Assert.Null(notification.IncidentId);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Review_CurrentUnknownQuotaProducer_KeepsFactsCurrentAndPreservesObjectPermissions(bool gatewayPermission)
    {
        await using var db = await AdminPushTestDatabase.TryCreateAsync();
        var notifier = new PrdAgent.Infrastructure.ModelPool.PoolFailoverNotifier(db.Context,
            NullLogger<PrdAgent.Infrastructure.ModelPool.PoolFailoverNotifier>.Instance);
        // Platform creation accepts this name; existing quota safety rules deliberately
        // withhold its identity. A missing identity is not evidence this event is historical.
        await notifier.NotifyQuotaExceededAsync("供应商（欧洲）", "notification-modern-model");
        var stored = await db.Context.AdminNotifications.Find(_ => true).SingleAsync();
        Assert.Null(stored.IncidentId);
        Assert.Equal("unknown", stored.IncidentState);
        Assert.Equal("unknown", stored.RequestOutcome);
        var controller = CreateNotificationsController(db.Context, "u1", adminRole: true,
            adminPermission: true, gatewayPermission: gatewayPermission);
        var item = Assert.Single(ReadNotificationItems(await controller.List(ct: CancellationToken.None)));
        var message = item.GetProperty("message").GetString();
        Assert.DoesNotContain("历史", message);
        Assert.Contains("结果", message);
        Assert.Equal("unknown", item.GetProperty("incidentState").GetString());
        Assert.Equal("unknown", item.GetProperty("requestOutcome").GetString());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("incidentId").ValueKind);
        if (gatewayPermission)
        {
            Assert.Equal(stored.Title, item.GetProperty("title").GetString());
            Assert.Equal(stored.Message, message);
            Assert.Contains("notification-modern-model", message);
        }
        else
        {
            Assert.Equal("模型服务状态需要网关管理员检查", item.GetProperty("title").GetString());
            Assert.DoesNotContain("notification-modern-model", message);
            Assert.DoesNotContain("供应商（欧洲）", message);
        }
        var after = await db.Context.AdminNotifications.Find(x => x.Id == stored.Id).SingleAsync();
        Assert.Equal(stored.Title, after.Title);
        Assert.Equal(stored.Message, after.Message);
        Assert.Null(after.IncidentId);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("null")]
    [InlineData("missing")]
    [InlineData(" ")]
    [InlineData("admin")]
    [InlineData(" AdMiN ")]
    public async Task NotificationsController_List_ShouldResolveLegacySectionsBeforeReturningDtos(string sectionState)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyQuotaAsync(testDb, sectionState);
        await InsertPersonalControlsAsync(testDb);
        var controller = CreateNotificationsController(testDb.Context, "u1");
        var items = ReadNotificationItems(await controller.List(ct: CancellationToken.None));

        Assert.Equal(new[] { "explicit-personal", "mine", "personal-global" },
            items.Select(x => x.GetProperty("id").GetString()).OrderBy(x => x).ToArray());
        Assert.All(items, x => Assert.Equal("personal", x.GetProperty("section").GetString()));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task NotificationsController_List_ShouldUseLivePermissionsWithoutInjectedClaims(bool adminRole, bool adminPermission)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyQuotaAsync(testDb, "null");
        var controller = CreateNotificationsController(testDb.Context, "u1",
            adminRole: adminRole, adminPermission: adminPermission);
        Assert.Equal(adminRole, controller.User.IsInRole(UserRole.ADMIN.ToString()));
        Assert.Empty(controller.User.FindAll("permissions"));

        var items = ReadNotificationItems(await controller.List(ct: CancellationToken.None));
        Assert.Equal(adminRole && adminPermission, items.Any(x => x.GetProperty("id").GetString() == "quota"));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task NotificationsController_HandleAll_ShouldUseLivePermissionsInsteadOfStaleClaims(bool adminPermission)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyQuotaAsync(testDb, "missing");
        var controller = CreateNotificationsController(testDb.Context, "u1", adminRole: true, adminPermission: adminPermission);
        // 公共通知路径不注入声明；即使残留管理声明，也必须服从当前有效权限。
        ((ClaimsIdentity)controller.User.Identity!).AddClaim(new Claim("permissions", AdminPermissionCatalog.SettingsWrite));
        var items = ReadNotificationItems(await controller.List(ct: CancellationToken.None));
        Assert.Equal(adminPermission, items.Any(x => x.GetProperty("id").GetString() == "quota"));
        Assert.IsType<OkObjectResult>(await controller.HandleAll(CancellationToken.None));
        var quota = await testDb.Context.AdminNotifications.Find(x => x.Id == "quota").SingleAsync();
        Assert.Equal(adminPermission ? "handled" : "open", quota.Status);
        Assert.Equal(QuotaRawMessage, quota.Message);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("null", false)]
    [InlineData("missing", false)]
    [InlineData("null", true)]
    [InlineData("missing", true)]
    public async Task NotificationsController_Handle_ShouldNotMutateLegacyAdminNotifications(string sectionState, bool handleAll)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyQuotaAsync(testDb, sectionState);
        await InsertPersonalControlsAsync(testDb);
        var controller = CreateNotificationsController(testDb.Context, "u1");
        if (handleAll)
        {
            Assert.IsType<OkObjectResult>(await controller.HandleAll(CancellationToken.None));
        }
        else
        {
            Assert.IsType<OkObjectResult>(await controller.Handle("mine", CancellationToken.None));
            Assert.IsType<NotFoundObjectResult>(await controller.Handle("quota", CancellationToken.None));
        }

        var records = await testDb.Context.AdminNotifications.Find(_ => true).ToListAsync();
        Assert.Equal("handled", records.Single(x => x.Id == "mine").Status);
        Assert.Equal("open", records.Single(x => x.Id == "other").Status);
        Assert.Equal(handleAll ? "handled" : "open", records.Single(x => x.Id == "explicit-personal").Status);
        var quota = records.Single(x => x.Id == "quota");
        Assert.Equal("open", quota.Status);
        Assert.Null(quota.HandledAt);
        Assert.Equal(QuotaRawMessage, quota.Message);
        var admin = CreateNotificationsController(testDb.Context, "u1", adminRole: true, adminPermission: true);
        Assert.IsType<OkObjectResult>(await admin.Handle("quota", CancellationToken.None));
        Assert.Equal("handled", (await testDb.Context.AdminNotifications.Find(x => x.Id == "quota").SingleAsync()).Status);
    }

    [Theory]
    [InlineData("LLM_ACCOUNT_OVERDUE", "账户欠费", "补缴费用")]
    [InlineData("LLM_INSUFFICIENT_BALANCE", "账户余额不足", "补充余额")]
    [InlineData("LLM_QUOTA_EXCEEDED", "可用额度已用尽或达到用量上限", "检查服务额度")]
    [InlineData("LLM_PAYMENT_REQUIRED", "账单或费用额度限制", "核对账单")]
    public void NotificationsController_BillingSummary_PreservesConfirmedCauseWithoutRawDiagnostics(string code, string reason, string action)
    {
        var failure = PrdAgent.Core.LlmGateway.GatewayBillingFailure.FromCode(code)!;
        var presentation = NotificationsController.ToUserReadablePresentation(new AdminNotification
        {
            Title = $"上游 AI 服务{failure.Reason}", Message = QuotaRawMessage,
            Source = "llm-gateway-quota", Section = AdminNotificationSections.Admin,
        });
        Assert.Contains(reason, presentation.Title);
        Assert.Contains(action, presentation.Message);
        Assert.Contains("备用线路", presentation.Message);
        Assert.DoesNotContain("OpenRouter", presentation.Message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("fix/quota-alert", presentation.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("llm-quota-exceeded")]
    [InlineData("llm-quota-exceeded:v2:0123456789abcdef")]
    public async Task NotificationsController_QuotaList_ShouldShowSummaryWithoutChangingStoredDiagnostics(string key)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
        {
            Id = "quota", Key = key, Title = "AI 服务额度不足", Message = QuotaRawMessage,
            Source = "llm-gateway-quota", Section = AdminNotificationSections.Admin,
        });
        var admin = CreateNotificationsController(testDb.Context, "u1", adminRole: true, adminPermission: true);
        var item = Assert.Single(ReadNotificationItems(await admin.List(ct: CancellationToken.None)));
        var message = item.GetProperty("message").GetString();
        Assert.Equal("AI 创作服务需要管理员处理", item.GetProperty("title").GetString());
        Assert.Contains("结果和当前状态尚未确认", message);
        Assert.Contains("管理员需要检查", message);
        Assert.DoesNotContain("fix/quota-alert", message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("anthropic/claude-sonnet", message, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("OpenRouter", message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("quota", item.GetProperty("id").GetString());
        Assert.Equal(key, item.GetProperty("key").GetString());
        Assert.Equal("llm-gateway-quota", item.GetProperty("source").GetString());
        var stored = await testDb.Context.AdminNotifications.Find(x => x.Id == "quota").SingleAsync();
        Assert.Equal(QuotaRawMessage, stored.Message);
        Assert.Equal("AI 服务额度不足", stored.Title);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("data-transfer", "null")]
    [InlineData("data-transfer", "missing")]
    [InlineData("data-transfer", " ")]
    [InlineData("data-transfer-accepted", "null")]
    [InlineData("data-transfer-accepted", "missing")]
    [InlineData("data-transfer-accepted", " ")]
    [InlineData("data-transfer-rejected", "null")]
    [InlineData("data-transfer-rejected", "missing")]
    [InlineData("data-transfer-rejected", " ")]
    public async Task NotificationsController_List_ShouldPreserveTargetedLegacyDataTransfersBeforeLimit(string prefix, string sectionState)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyDataTransferAsync(testDb, prefix, sectionState);
        await InsertPersonalControlsAsync(testDb);
        var controller = CreateNotificationsController(testDb.Context, "u1");
        var items = ReadNotificationItems(await controller.List(ct: CancellationToken.None));

        Assert.Equal(new[] { "explicit-personal", "mine", "personal-global", "transfer" },
            items.Select(x => x.GetProperty("id").GetString()).OrderBy(x => x).ToArray());
        var transfer = Assert.Single(items, x => x.GetProperty("id").GetString() == "transfer");
        Assert.Equal("personal", transfer.GetProperty("section").GetString());
        Assert.Equal("个人通知", transfer.GetProperty("sectionLabel").GetString());
        Assert.Equal("本人数据分享", transfer.GetProperty("title").GetString());
        var stored = await testDb.Context.AdminNotifications.Find(x => x.Id == "transfer").SingleAsync();
        Assert.Equal("system", stored.Source);
        Assert.Equal("u1", stored.TargetUserId);
        Assert.True(string.IsNullOrWhiteSpace(stored.Section));
        Assert.Equal("open", stored.Status);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("data-transfer", false)]
    [InlineData("data-transfer", true)]
    [InlineData("data-transfer-accepted", false)]
    [InlineData("data-transfer-accepted", true)]
    [InlineData("data-transfer-rejected", false)]
    [InlineData("data-transfer-rejected", true)]
    public async Task NotificationsController_Handle_ShouldPreserveTargetedLegacyDataTransfers(string prefix, bool handleAll)
    {
        await using var testDb = await AdminPushTestDatabase.TryCreateAsync();
        await InsertLegacyDataTransferAsync(testDb, prefix, "null");
        var controller = CreateNotificationsController(testDb.Context, "u1");
        Assert.IsType<OkObjectResult>(handleAll
            ? await controller.HandleAll(CancellationToken.None)
            : await controller.Handle("transfer", CancellationToken.None));
        var records = await testDb.Context.AdminNotifications.Find(_ => true).ToListAsync();
        Assert.Equal("handled", records.Single(x => x.Id == "transfer").Status);
        foreach (var id in new[] { "transfer-other", "transfer-global", "transfer-admin", "transfer-quota" })
        {
            var record = records.Single(x => x.Id == id);
            Assert.Equal("open", record.Status);
            Assert.Null(record.HandledAt);
            Assert.IsType<NotFoundObjectResult>(await controller.Handle(id, CancellationToken.None));
        }
        Assert.All(records.Where(x => x.Id.StartsWith("system-admin-", StringComparison.Ordinal)),
            x => Assert.Equal("open", x.Status));
    }

    private static async Task InsertLegacyDataTransferAsync(AdminPushTestDatabase db, string prefix, string sectionState)
    {
        const string transferId = "1234567890abcdef1234567890abcdef";
        var document = new AdminNotification
        {
            Id = "transfer", Key = $"{prefix}:{transferId}", Source = "system", TargetUserId = "u1",
            Title = "本人数据分享", ActionUrl = $"/data-transfers?id={transferId}",
            CreatedAt = DateTime.UtcNow.AddDays(-1),
        }.ToBsonDocument();
        var sectionField = BsonClassMap.LookupClassMap(typeof(AdminNotification))
            .GetMemberMap(nameof(AdminNotification.Section)).ElementName;
        if (sectionState == "missing") document.Remove(sectionField);
        else document[sectionField] = sectionState == "null" ? BsonNull.Value : new BsonString(sectionState);
        await db.Context.Database.GetCollection<BsonDocument>("admin_notifications").InsertOneAsync(document);
        await db.Context.AdminNotifications.InsertManyAsync(new[]
        {
            new AdminNotification { Id = "transfer-other", Key = $"{prefix}:2234567890abcdef1234567890abcdef", Source = "system", TargetUserId = "u2" },
            new AdminNotification { Id = "transfer-global", Key = $"{prefix}:3234567890abcdef1234567890abcdef", Source = "system" },
            new AdminNotification { Id = "transfer-admin", Key = $"{prefix}:4234567890abcdef1234567890abcdef", Source = "system", TargetUserId = "u1", Section = AdminNotificationSections.Admin },
            new AdminNotification { Id = "transfer-quota", Key = $"{prefix}:5234567890abcdef1234567890abcdef", Source = "llm-gateway-quota", TargetUserId = "u1" },
        }.Concat(Enumerable.Range(0, 201).Select(index => new AdminNotification
        {
            Id = $"system-admin-{index}", Key = $"system-admin:{index}", Source = "system", TargetUserId = "u1",
        })));
    }

    private static async Task InsertLegacyQuotaAsync(AdminPushTestDatabase db, string sectionState)
    {
        var document = new AdminNotification
        {
            Id = "quota", Key = "llm-quota-exceeded:v2:0123456789abcdef",
            Title = "AI 服务额度不足", Message = QuotaRawMessage, Source = "llm-gateway-quota",
        }.ToBsonDocument();
        var sectionField = BsonClassMap.LookupClassMap(typeof(AdminNotification))
            .GetMemberMap(nameof(AdminNotification.Section)).ElementName;
        if (sectionState == "missing") document.Remove(sectionField);
        else document[sectionField] = sectionState == "null" ? BsonNull.Value : new BsonString(sectionState);
        var collection = db.Context.Database.GetCollection<BsonDocument>("admin_notifications");
        await collection.InsertOneAsync(document);
        var stored = await collection.Find(_ => true).SingleAsync();
        Assert.Equal(sectionState != "missing", stored.Contains(sectionField));
        if (sectionState == "null") Assert.True(stored[sectionField].IsBsonNull);
    }

    private static Task InsertPersonalControlsAsync(AdminPushTestDatabase db)
        => db.Context.AdminNotifications.InsertManyAsync(new[]
        {
            new AdminNotification { Id = "mine", Title = "本人提醒", Source = "defect-agent", TargetUserId = "u1" },
            new AdminNotification { Id = "other", Title = "他人提醒", Source = "defect-agent", TargetUserId = "u2" },
            new AdminNotification { Id = "personal-global", Title = "个人分区公告", Source = "defect-agent" },
            new AdminNotification { Id = "explicit-personal", Source = "llm-gateway-quota", Section = AdminNotificationSections.Personal, TargetUserId = "u1" },
        });

    private static JsonElement[] ReadNotificationItems(IActionResult result)
    {
        var ok = Assert.IsType<OkObjectResult>(result);
        return JsonSerializer.SerializeToElement(ok.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web))
            .GetProperty("data").GetProperty("items").EnumerateArray().ToArray();
    }

    [Fact]
    [Trait("Category", "Manual")]
    public async Task RealBarkSmoke_AggregatesDefectsAndPreservesImages_WhenKeyIsConfigured()
    {
        var key = Environment.GetEnvironmentVariable("REAL_BARK_KEY");
        if (string.IsNullOrWhiteSpace(key)) return;

        var testDb = await AdminPushTestDatabase.TryCreateAsync();

        try
        {
            var service = CreateService(testDb.Context, new DirectHttpClientFactory());
            var now = DateTime.UtcNow;
            var images = new[]
            {
                "https://picsum.photos/seed/prd-agent-bark-defect-a/960/540",
                "https://picsum.photos/seed/prd-agent-bark-defect-b/960/540",
            };

            await testDb.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription
            {
                UserId = "inernoro",
                TopicKey = "defect-management",
                Enabled = true,
                ChannelType = "bark",
                BarkKey = key,
                BarkServerUrl = "https://api.day.app",
                BarkGroup = "MAP System-{{appname}}",
                BarkIcon = images[0],
                BarkImageTemplate = "{{imageUrl}}",
                BarkUrlTemplate = "https://admin-push-bark-protocol-codex-prd-agent.miduo.org/defect-agent?id={{notificationId}}",
            });

            for (var i = 0; i < images.Length; i++)
            {
                var defect = new DefectReport
                {
                    Id = Guid.NewGuid().ToString("N"),
                    DefectNo = $"LOCAL-BARK-{now:HHmmss}-{i + 1}",
                    Title = $"本地 Bark 图片推送验收缺陷 {i + 1}",
                    RawContent = "用于验证管理员推送 Bark 协议 image 参数，不写入真实 key。",
                    Status = DefectStatus.Submitted,
                    Severity = i == 0 ? DefectSeverity.Major : DefectSeverity.Minor,
                    Priority = DefectPriority.Medium,
                    ReporterId = "codex-local",
                    ReporterName = "Codex Local",
                    AssigneeId = "inernoro",
                    AssigneeName = "inernoro",
                    CreatedAt = now.AddSeconds(i),
                    UpdatedAt = now.AddSeconds(i),
                };
                await testDb.Context.DefectReports.InsertOneAsync(defect);

                await testDb.Context.AdminNotifications.InsertOneAsync(new AdminNotification
                {
                    Id = defect.Id,
                    Key = $"real-bark-defect:{defect.Id}",
                    TargetUserId = "inernoro",
                    Title = $"收到新缺陷：{defect.DefectNo}",
                    Message = $"Codex Local 给你提交了一个缺陷：{defect.Title}",
                    Level = defect.Severity == DefectSeverity.Major ? "warning" : "info",
                    ActionLabel = "查看详情",
                    ActionUrl = $"/defect-agent?id={defect.Id}",
                    Source = "defect-agent",
                    Attachments =
                    [
                        new NotificationAttachment
                        {
                            Name = $"defect-{i + 1}.jpg",
                            Url = images[i],
                            MimeType = "image/jpeg",
                        },
                    ],
                    CreatedAt = now.AddSeconds(i),
                    UpdatedAt = now.AddSeconds(i),
                    ExpiresAt = now.AddDays(1),
                });
            }

            await service.DispatchPendingAsync(CancellationToken.None);

            var logs = await testDb.Context.AdminPushDeliveryLogs.Find(x => x.UserId == "inernoro").ToListAsync();
            var receipt = Assert.Single(logs);
            Assert.True(receipt.Success, receipt.ErrorMessage);
            Assert.Equal(2, receipt.CoveredNotificationIds.Count);
            var originals = await testDb.Context.AdminNotifications.Find(_ => true).ToListAsync();
            Assert.Equal(images, originals.OrderBy(n => n.CreatedAt).Select(n => Assert.Single(n.Attachments ?? []).Url));
        }
        finally
        {
            await testDb.DisposeAsync();
        }
    }

    internal static readonly IAdminNotificationAudience AllowedAudience = new AllowAdminAudience();
    private sealed class AllowAdminAudience : IAdminNotificationAudience
    {
        public Task<bool> CanReceiveAdminAsync(string userId, CancellationToken ct) => Task.FromResult(true);
        public Task<bool> CanReceiveGatewayAsync(string userId, CancellationToken ct) => Task.FromResult(true);
    }

    private sealed class GeneralAdminAudience : IAdminNotificationAudience
    {
        public Task<bool> CanReceiveAdminAsync(string userId, CancellationToken ct) => Task.FromResult(true);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ExternalGatewayDelivery_RequiresGatewayPermission_BeyondGeneralOperationalPermission()
    {
        await using var db = await AdminPushTestDatabase.TryCreateAsync();
        await SeedChannelAsync(db.Context);
        await db.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Source = "llm-gateway-quota", IncidentId = "private-route", Title = "私有供应商额度不足", Level = "error",
            CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        var http = new RecordingHttpClientFactory();
        var service = new AdminPushNotificationService(db.Context, http, new AllowAllUrlValidator(), TestConfiguration,
            NullLogger<AdminPushNotificationService>.Instance, audience: new GeneralAdminAudience());
        await service.DispatchPendingAsync(default);
        Assert.Empty(http.Requests);
        Assert.Equal(1, await db.Context.AdminNotifications.CountDocumentsAsync(n => n.Status == "open"));
        Assert.Equal(0, await db.Context.AdminPushDeliveryLogs.CountDocumentsAsync(_ => true));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("llm-gateway-quota")]
    [InlineData("platform-key-integrity")]
    public async Task ExternalRootDelivery_UsesReservedIdentityWithoutPersistedUser(string source)
    {
        await using var db = await AdminPushTestDatabase.TryCreateAsync();
        Assert.False(await db.Context.Users.Find(u => u.UserId == AdminPermissionCatalog.RootUserId).AnyAsync());
        var permissions = new PrdAgent.Infrastructure.Services.AdminPermissionService(
            db.Context, new Moq.Mock<ISystemRoleCacheService>(Moq.MockBehavior.Strict).Object);
        var audience = new AdminNotificationAudience(db.Context, permissions);
        await db.Context.AdminPushSubscriptions.InsertOneAsync(new AdminPushSubscription {
            UserId = AdminPermissionCatalog.RootUserId, TopicKey = "system-alert", Enabled = true,
            ChannelType = "url", Method = "GET", UrlTemplate = "https://example.com/push/{{message}}",
        });
        await db.Context.AdminNotifications.InsertOneAsync(new AdminNotification {
            Source = source, Title = "隔离根账号告警", Level = "error", CreatedAt = DateTime.UtcNow.AddMinutes(-1),
        });
        var http = new RecordingHttpClientFactory();
        var configuration = new ConfigurationBuilder().AddConfiguration(TestConfiguration)
            .AddInMemoryCollection(new Dictionary<string, string?> { ["AdminPush:AggregationSeconds"] = "0" }).Build();
        var service = new AdminPushNotificationService(db.Context, http, new AllowAllUrlValidator(), configuration,
            NullLogger<AdminPushNotificationService>.Instance, audience: audience);
        await service.DispatchPendingAsync(default);
        Assert.Single(http.Requests);
        Assert.True((await db.Context.AdminPushDeliveryLogs.Find(_ => true).SingleAsync()).Success);
        Assert.False(await audience.CanReceiveAdminAsync("missing-user", default));
        Assert.False(await audience.CanReceiveGatewayAsync("missing-user", default));
    }

    private static AdminPushNotificationService CreateService(
        MongoDbContext db,
        RecordingHttpClientFactory http,
        IConfiguration? configuration = null)
    {
        return new AdminPushNotificationService(
            db,
            http,
            new AllowAllUrlValidator(),
            new ConfigurationBuilder().AddConfiguration(configuration ?? TestConfiguration)
                .AddInMemoryCollection(new Dictionary<string, string?> { ["AdminPush:AggregationSeconds"] = "0" }).Build(),
            NullLogger<AdminPushNotificationService>.Instance, audience: AllowedAudience);
    }

    private static AdminPushNotificationService CreateService(
        MongoDbContext db,
        DirectHttpClientFactory http,
        IConfiguration? configuration = null)
    {
        return new AdminPushNotificationService(
            db,
            http,
            new AllowAllUrlValidator(),
            new ConfigurationBuilder().AddConfiguration(configuration ?? TestConfiguration)
                .AddInMemoryCollection(new Dictionary<string, string?> { ["AdminPush:AggregationSeconds"] = "0" }).Build(),
            NullLogger<AdminPushNotificationService>.Instance, audience: AllowedAudience);
    }

    private static NotificationsController CreateNotificationsController(
        MongoDbContext db,
        string userId,
        bool stableSmoke = false,
        bool adminRole = false,
        bool adminPermission = false,
        bool gatewayPermission = false)
    {
        var push = CreateService(db, new RecordingHttpClientFactory(HttpStatusCode.OK));
        var events = new AdminNotificationEventService(
            db,
            new AdminPushDispatchSignal(),
            NullLogger<AdminNotificationEventService>.Instance);

        var claims = new List<Claim>
        {
            new("sub", userId),
            new("role", (adminRole ? UserRole.ADMIN : UserRole.QA).ToString()),
        };
        if (stableSmoke)
        {
            claims.Add(new Claim(
                PrdAgent.Api.Authentication.StableSmokeAuthenticationHandler.ClaimTypeIsStableSmokeAccess,
                "1"));
        }

        IReadOnlyList<string> effectivePermissions = adminPermission
            ? [AdminPermissionCatalog.Access, AdminPermissionCatalog.SettingsWrite]
            : [AdminPermissionCatalog.Access];
        if (gatewayPermission) effectivePermissions = effectivePermissions.Append(AdminPermissionCatalog.LlmGatewayAccess).ToArray();
        var permissions = new Moq.Mock<IAdminPermissionService>(Moq.MockBehavior.Strict);
        permissions.Setup(x => x.GetEffectivePermissionsAsync(userId, false, Moq.It.IsAny<CancellationToken>()))
            .Returns(Task.FromResult(effectivePermissions));

        return new NotificationsController(db, push, events, TestConfiguration, permissions.Object)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(claims, "test", ClaimTypes.Name, "role")),
                },
            },
        };
    }

    private static readonly IConfiguration TestConfiguration = new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["App:FrontendBaseUrl"] = "https://admin-push-bark-protocol-codex-prd-agent.miduo.org",
            ["StableSmokeAuthentication:NotificationTargetUsername"] = "admin",
        })
        .Build();

    private static readonly IConfiguration EmptyConfiguration = new ConfigurationBuilder().Build();

    internal sealed class AdminPushTestDatabase : IAsyncDisposable
    {
        private AdminPushTestDatabase(MongoClient client, string databaseName, MongoDbContext context, string connectionString)
        {
            ConnectionString = connectionString;
            Client = client;
            DatabaseName = databaseName;
            Context = context;
        }

        public string ConnectionString { get; }
        public MongoClient Client { get; }
        public string DatabaseName { get; }
        public MongoDbContext Context { get; }

        public static async Task<AdminPushTestDatabase> TryCreateAsync()
        {
            var uri =
                Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")
                ?? Environment.GetEnvironmentVariable("ADMIN_PUSH_TEST_MONGO_URI");
            if (string.IsNullOrWhiteSpace(uri)) uri = "mongodb://localhost:27018";

            var databaseName = "prdagent_admin_push_test_" + Guid.NewGuid().ToString("N");
            try
            {
                var client = new MongoClient(uri);
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                await client.GetDatabase("admin").RunCommandAsync((Command<MongoDB.Bson.BsonDocument>)"{ping:1}", cancellationToken: cts.Token);
                return new AdminPushTestDatabase(client, databaseName, new MongoDbContext(uri, databaseName), uri);
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException(
                    "通知测试需要独立 MongoDB。CI 请设置 MONGODB_TEST_CONNECTION；" +
                    "本地默认使用 mongodb://localhost:27018。禁止在 MongoDB 不可达时静默通过。",
                    ex);
            }
        }

        public async ValueTask DisposeAsync()
        {
            await Client.DropDatabaseAsync(DatabaseName);
        }
    }

    private sealed class AllowAllUrlValidator : ISafeOutboundUrlValidator
    {
        public Task<Uri> EnsureSafeHttpUrlAsync(string? url, string purpose, CancellationToken ct = default)
        {
            return Task.FromResult(new Uri(url ?? string.Empty));
        }

        public bool IsSafeAddress(IPAddress address) => true;
    }

    private sealed class RecordingHttpClientFactory : IHttpClientFactory
    {
        private readonly Queue<HttpStatusCode> _statuses;

        public RecordingHttpClientFactory(params HttpStatusCode[] statuses)
        {
            _statuses = new Queue<HttpStatusCode>(statuses.Length == 0 ? [HttpStatusCode.OK] : statuses);
        }

        public List<RecordedRequest> Requests { get; } = [];

        public HttpClient CreateClient(string name)
        {
            return new HttpClient(new RecordingHandler(Requests, _statuses));
        }
    }

    private sealed class DirectHttpClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new();
    }

    private sealed class RecordingHandler : HttpMessageHandler
    {
        private readonly List<RecordedRequest> _requests;
        private readonly Queue<HttpStatusCode> _statuses;

        public RecordingHandler(List<RecordedRequest> requests, Queue<HttpStatusCode> statuses)
        {
            _requests = requests;
            _statuses = statuses;
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            _requests.Add(new RecordedRequest(
                request.Method,
                request.RequestUri ?? new Uri("https://example.com"),
                request.Content == null ? null : await request.Content.ReadAsStringAsync(cancellationToken)));

            var status = _statuses.Count > 1 ? _statuses.Dequeue() : _statuses.Peek();
            return new HttpResponseMessage(status)
            {
                Content = new StringContent(status == HttpStatusCode.OK ? "ok" : "failed"),
            };
        }
    }

    private sealed record RecordedRequest(HttpMethod Method, Uri Uri, string? Body);
}
