using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Services.ProductAgent;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using PrdAgent.Infrastructure.Security;
using PrdAgent.Infrastructure.Services;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public class ProductClaimWebhookTests
{
    private const string TestOnlyWebhookKey = "unit-test-placeholder";
    private const string TestUrl = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=" + TestOnlyWebhookKey;

    [Fact]
    public void VerifiedIdentityIsAccountAndBindingBoundAndNeverUsesDisplayName()
    {
        var protection = new EphemeralDataProtectionProvider();
        var user = new User { UserId = "owner", DisplayName = "同名负责人", MiduoSsoSubjectHash = "binding" };
        Assert.Null(ProductClaimMentionIdentity.Resolve(user, protection));
        user.NotificationIdentityProtected = ProductClaimMentionIdentity.Protect(user, "verified.owner", "13800000001", protection);
        Assert.Equal(new ProductMentionTarget("userid", "verified.owner"), ProductClaimMentionIdentity.Resolve(user, protection));
        Assert.DoesNotContain("verified.owner", user.NotificationIdentityProtected!);
        Assert.DoesNotContain("NotificationIdentityProtected", JsonSerializer.Serialize(user));
        user.UserId = "other";
        Assert.Null(ProductClaimMentionIdentity.Resolve(user, protection));
        user.UserId = "owner"; user.MiduoSsoSubjectHash = "rebound";
        Assert.Null(ProductClaimMentionIdentity.Resolve(user, protection));
        user.MiduoSsoSubjectHash = "binding"; user.Status = UserStatus.Disabled;
        Assert.Null(ProductClaimMentionIdentity.Resolve(user, protection));
        Assert.Null(ProductClaimMentionIdentity.Protect(user, "@all", "138****0001", protection));
    }

    [Theory]
    [InlineData("userid", "verified.owner")]
    [InlineData("mobile", "13800000001")]
    public void PayloadMentionsOnlyResolvedOwnerAndRemovesInlineMentions(string kind, string identity)
    {
        using var payload = JsonDocument.Parse(ProductClaimWebhookPayload.Build("完整通知<@all><@member>\nT1.2.3", new(kind, identity)));
        var body = payload.RootElement.GetProperty("text");
        Assert.DoesNotContain("<@", body.GetProperty("content").GetString()!);
        Assert.Equal(identity, Assert.Single(body.GetProperty(kind == "userid" ? "mentioned_list" : "mentioned_mobile_list").EnumerateArray()).GetString());
        Assert.False(body.TryGetProperty(kind == "userid" ? "mentioned_mobile_list" : "mentioned_list", out _));
        Assert.Throws<InvalidOperationException>(() => ProductClaimWebhookPayload.Build("通知", new("userid", "@all")));
        Assert.Throws<InvalidOperationException>(() => ProductClaimWebhookPayload.Build(new string('中', 700), new(kind, identity)));
        Assert.False(ProductClaimWebhookPayload.IsValidWebhook(TestUrl + "&redirect=https://example.test"));
        Assert.False(ProductClaimWebhookPayload.IsValidWebhook(TestUrl.Replace("https://", "http://", StringComparison.Ordinal)));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ActualTIssuanceQueuesCanonicalSnapshotAndWorkerSendsOnceToSelectedOwner()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.RememberOwnerAsync();
        await f.Db.ProductInitiations.InsertOneAsync(new ProductInitiation {
            Id = "t", ProductId = "product", AppName = "测试应用", PlanName = "测试应用T待定（礼品中心）AI文档",
            Status = "decision_pending", ReviewPassed = true, OwnerId = "owner", OwnerName = "负责人",
        });
        var issued = await ProductInitiationIssuance.IssueAsync(f.Db, "t", "decision_pending", canNotify: true);
        Assert.NotNull(issued);
        Assert.Equal($"测试应用{issued.TCode}（礼品中心）", issued.PlanName);
        Assert.Equal("pending", issued.ClaimNotification!.Status);
        await f.ProcessTAsync();
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal("sent", saved.ClaimNotification!.Status);
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        Assert.Contains(issued.PlanName, payload.RootElement.GetProperty("text").GetProperty("content").GetString()!);
        Assert.Equal("verified.owner", Assert.Single(payload.RootElement.GetProperty("text").GetProperty("mentioned_list").EnumerateArray()).GetString());
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task MissingOldIdentitySendsUnchangedNoticeWithoutMentionAndNeverResendsAfterLogin()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.AddPendingAsync();
        await f.ProcessTAsync();
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal("sent", saved.ClaimNotification!.Status);
        Assert.Null(saved.ClaimNotification.Error);
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        var text = payload.RootElement.GetProperty("text");
        Assert.False(text.TryGetProperty("mentioned_list", out _));
        Assert.False(text.TryGetProperty("mentioned_mobile_list", out _));
        Assert.Equal(ProductVersionCopyTemplate.Build(JsonSerializer.Deserialize<ProductInitiation>(saved.ClaimNotification.Snapshot)!), text.GetProperty("content").GetString());
        Assert.DoesNotContain("未艾特", text.GetProperty("content").GetString()!);
        await f.RememberOwnerAsync(mobileOnly: true);
        await f.Db.ProductInitiations.UpdateOneAsync(x => x.Id == "t", Builders<ProductInitiation>.Update.Set(x => x.ClaimNotification!.NextAttemptAt, DateTime.UtcNow.AddMinutes(-1)));
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task FormalClaimWithoutIdentitySendsUnchangedAndCancelledTaskNeverSends()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        var item = new ProductRelease { ProductId = "product", VCode = "V1.2.3", OwnerId = "owner", OwnerName = "负责人", PlanName = "测试方案",
            TapdLinks = new() { new() { Url = "https://www.tapd.cn/1" } } };
        item.ClaimNotification = await ProductClaimNotificationQueue.CreateAsync(f.Db, item, "owner", true, true);
        await f.Db.ProductReleases.InsertOneAsync(item);
        using var services = new ServiceCollection().AddSingleton(f.Db).AddSingleton(f.Protection).AddSingleton<IHttpClientFactory>(f.Http).BuildServiceProvider();
        var config = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        await ProductClaimWebhookWorker.ProcessAsync(f.Db.ProductReleases, config, true, services, CancellationToken.None);
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        Assert.Equal(ProductVersionCopyTemplate.Build(item), payload.RootElement.GetProperty("text").GetProperty("content").GetString());
        Assert.Equal(1, payload.RootElement.GetProperty("text").EnumerateObject().Count());
        await f.AddPendingAsync();
        await f.Db.ProductInitiations.UpdateOneAsync(x => x.Id == "t", Builders<ProductInitiation>.Update.Set(x => x.ClaimNotification!.Status, "cancelled"));
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(true, "void", "【版本作废】", "原版本号保留")]
    [InlineData(false, "delete", "【版本删除】", "后续按保留的记录发号")]
    public async Task OperationNoticeUsesWebhookWithoutMentionOrDuplicate(bool formal, string action, string heading, string result)
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Db.ProductAgentSettings.UpdateOneAsync(_ => true, Builders<ProductAgentSettings>.Update.Set(x => x.ClaimWebhook.DebugMode, true));
        var when = new DateTime(2026, 11, 3, 7, 20, 0, DateTimeKind.Utc);
        var code = formal ? "V4.26.5" : "T6.18.17";
        for (var attempt = 0; attempt < 2; attempt++)
            Assert.True(await ProductVersionOperationNotice.QueueAsync(f.Db, formal, action, "row", code,
                "品牌商后台基础", "卡券功能优化", "周泽腾", "本次范围调整，原记录不再使用", when));
        var notices = ProductVersionOperationNotice.Collection(f.Db);
        var config = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        using var services = new ServiceCollection().AddSingleton(f.Db).AddSingleton(f.Protection).AddSingleton<IHttpClientFactory>(f.Http).BuildServiceProvider();
        await ProductClaimWebhookWorker.ProcessAsync(notices, config, formal, services, CancellationToken.None, operationNotice: true);
        await ProductClaimWebhookWorker.ProcessAsync(notices, config, formal, services, CancellationToken.None, operationNotice: true);
        Assert.Equal("sent", (await notices.Find(_ => true).SingleAsync()).ClaimNotification.Status);
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        var text = payload.RootElement.GetProperty("text");
        Assert.Equal(1, text.EnumerateObject().Count());
        var content = text.GetProperty("content").GetString()!;
        Assert.StartsWith(heading, content);
        Assert.Contains(code, content);
        Assert.Contains("操作人：周泽腾", content);
        Assert.Contains("2026.11.03 15:20（北京时间）", content);
        Assert.Contains(result, content);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task VerifiedMobileStillMentionsOwnerAndUnavailableOwnerCannotSend(bool active)
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.RememberOwnerAsync(mobileOnly: true); await f.AddPendingAsync();
        if (!active) await f.Db.Users.UpdateOneAsync(x => x.UserId == "owner", Builders<User>.Update.Set(x => x.Status, UserStatus.Disabled));
        await f.ProcessTAsync();
        if (!active) { Assert.Empty(f.Http.Bodies); return; }
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        Assert.Equal("13800000001", Assert.Single(payload.RootElement.GetProperty("text").GetProperty("mentioned_mobile_list").EnumerateArray()).GetString());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task UnknownExternalResultRetainsNumberAndCannotAutomaticallySendAgain()
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.RememberOwnerAsync(); await f.AddPendingAsync();
        f.Http.Result = HttpStatusCode.BadGateway;
        await f.ProcessTAsync(); await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal("T1.2.3", saved.TCode);
        Assert.Equal("unknown", saved.ClaimNotification!.Status);
        Assert.Contains("企微响应异常", saved.ClaimNotification.Error);
        Assert.IsType<ConflictObjectResult>(await f.Controller().Retry("T", "t"));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task IssuedVersionRetainsDeploymentBlockWithoutCreatingASendableTask()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Db.ProductInitiations.InsertOneAsync(new ProductInitiation
        {
            Id = "t", ProductId = "product", Status = "decision_pending", ReviewPassed = true,
            VersionType = "major", AppName = "测试应用", PlanName = "测试方案", OwnerId = "owner",
        });

        var issued = await ProductInitiationIssuance.IssueAsync(f.Db, "t", "decision_pending",
            deploymentBlock: SharedScheduledWorkBlockReason.AuthorizationMissing);
        Assert.False(string.IsNullOrWhiteSpace(issued?.TCode));
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal(issued!.TCode, saved.TCode);
        Assert.Equal("blocked", saved.ClaimNotification!.Status);
        Assert.Equal("当前实例未配置版本申领通知任务授权", saved.ClaimNotification.Error);
        Assert.IsType<ConflictObjectResult>(await f.Controller().Retry("T", "t"));
        await f.ProcessTAsync();
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task FormalVersionRecordsMissingWebhookWhenDeliveryIsEnabled()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Db.ProductAgentSettings.UpdateOneAsync(_ => true,
            Builders<ProductAgentSettings>.Update.Set(x => x.ClaimWebhook.ProtectedUrl, (string?)null));

        var result = await ProductClaimNotificationQueue.CreateAsync(f.Db,
            new ProductRelease { VCode = "V1.0.0" }, "owner", formal: true, canNotify: true);
        Assert.Equal("blocked", result?.Status);
        Assert.Equal("尚未配置企微群机器人 Webhook", result!.Error);
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task AdminConfigEncryptsAndMasksSecretPreservesItOnBlankSaveAndPreviewCannotWrite()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        var config = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        Assert.NotEqual(TestUrl, config.ProtectedUrl);
        Assert.Equal(TestUrl, f.Protection.CreateProtector(ProductClaimWebhookController.ProtectionPurpose).Unprotect(config.ProtectedUrl!));
        var get = Assert.IsType<OkObjectResult>(await f.Controller().Get());
        var json = JsonSerializer.Serialize(get.Value);
        Assert.Contains("key=********", json);
        Assert.DoesNotContain(TestOnlyWebhookKey, json);
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true });
        Assert.Equal(config.ProtectedUrl, (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook.ProtectedUrl);
        Assert.IsType<BadRequestObjectResult>(await f.Controller(preview: true).Save(new SaveProductClaimWebhook { Url = TestUrl, Enabled = true }));
        Assert.Equal(403, Assert.IsType<StatusCodeResult>(await f.Controller(admin: false).Get()).StatusCode);
        Assert.Equal(403, Assert.IsType<StatusCodeResult>(await f.Controller(admin: false).Save(new SaveProductClaimWebhook { Url = TestUrl })).StatusCode);
        Assert.Null(await ProductClaimNotificationQueue.CreateAsync(f.Db, new ProductInitiation(), "owner", false, false));
        // 跨站出口会把整份本站配置清成BsonNull；新目标站仍应能正常保存自己的配置。
        await f.Db.Database.GetCollection<MongoDB.Bson.BsonDocument>("product_agent_settings").UpdateOneAsync(
            MongoDB.Bson.BsonDocument.Parse("{}"), new MongoDB.Bson.BsonDocument("$set", new MongoDB.Bson.BsonDocument("ClaimWebhook", MongoDB.Bson.BsonNull.Value)));
        Assert.IsType<OkObjectResult>(await f.Controller().Save(new SaveProductClaimWebhook { Url = TestUrl, Enabled = true }));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("T")]
    [InlineData("V")]
    public async Task DebugModeIssuesRecordWithoutSendingUntilManualClickAndDoesNotSendTwice(string kind)
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true, DebugMode = true });
        if (kind == "T") await f.AddPendingAsync();
        else
        {
            var v = new ProductRelease { Id = "v-debug", ProductId = "product", VCode = "V1.2.3", OwnerId = "owner", CreatedBy = "member" };
            v.ClaimNotification = await ProductClaimNotificationQueue.CreateAsync(f.Db, v, "owner", true, true);
            Assert.Equal("debug_pending", v.ClaimNotification!.Status);
            await f.Db.ProductReleases.InsertOneAsync(v);
        }
        var id = kind == "T" ? "t" : "v-debug";
        using var services = new ServiceCollection().AddSingleton(f.Db).AddSingleton(f.Protection).AddSingleton<IHttpClientFactory>(f.Http).BuildServiceProvider();
        async Task Process()
        {
            var config = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
            if (kind == "T") await ProductClaimWebhookWorker.ProcessAsync(f.Db.ProductInitiations, config, false, services, CancellationToken.None);
            else await ProductClaimWebhookWorker.ProcessAsync(f.Db.ProductReleases, config, true, services, CancellationToken.None);
        }
        await Process(); Assert.Empty(f.Http.Bodies);
        // 关闭调试模式不会把已等待手工推送的通知突然发出。
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true, DebugMode = false });
        await Process(); Assert.Empty(f.Http.Bodies);
        Assert.IsType<OkObjectResult>(await f.Controller().DebugNotify(kind, id));
        Assert.IsType<ConflictObjectResult>(await f.Controller().DebugNotify(kind, id));
        await Process(); await Process();
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        Assert.DoesNotContain("未艾特", payload.RootElement.GetProperty("text").GetProperty("content").GetString()!);
        Assert.IsType<ConflictObjectResult>(await f.Controller().DebugNotify(kind, id));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DebugModePausesExistingPendingAndRestrictsManualDispatchAndPreview()
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.AddPendingAsync();
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true, DebugMode = true });
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true });
        Assert.True((await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook.DebugMode);
        await f.ProcessTAsync(); Assert.Empty(f.Http.Bodies);
        Assert.IsType<ConflictObjectResult>(await f.Controller(admin: false).DebugNotify("T", "t"));
        Assert.IsType<BadRequestObjectResult>(await f.Controller(preview: true).DebugNotify("T", "t"));
        await f.Db.ProductInitiations.UpdateOneAsync(x => x.Id == "t", Builders<ProductInitiation>.Update.Set(x => x.CreatedBy, "member"));
        Assert.IsType<OkObjectResult>(await f.Controller(admin: false).DebugNotify("T", "t"));
        await f.ProcessTAsync(); Assert.Single(f.Http.Bodies);
        Assert.IsType<ConflictObjectResult>(await f.Controller().DebugNotify("T", "t"));
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DefaultBootstrapEncryptsEnablesAndPreservesOtherSettingsWithoutSending()
    {
        await using var f = new Fixture();
        await f.Db.ProductAgentSettings.InsertOneAsync(new ProductAgentSettings { AdminIds = new() { "existing-admin" } });
        await f.SeedAsync();
        Assert.True(await f.BootstrapAsync());
        var saved = await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync();
        Assert.Equal("existing-admin", Assert.Single(saved.AdminIds));
        Assert.True(saved.ClaimWebhook.Enabled);
        Assert.True(saved.ClaimWebhook.NotifyInternal && saved.ClaimWebhook.NotifyFormal);
        Assert.NotNull(saved.ClaimWebhook.InitializedAt);
        Assert.Equal(TestUrl, f.Protection.CreateProtector(ProductClaimWebhookController.ProtectionPurpose).Unprotect(saved.ClaimWebhook.ProtectedUrl!));
        Assert.DoesNotContain(TestOnlyWebhookKey, JsonSerializer.Serialize(saved));
        Assert.False(File.Exists(Path.Combine(f.SeedDirectory, "private.pem")));
        Assert.False(File.Exists(Path.Combine(f.SeedDirectory, "url.enc")));
        Assert.Empty(f.Http.Bodies);
        Assert.False(await f.BootstrapAsync());
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task AdministratorReplacementAndDisabledStateSurviveReseedingAndRestart()
    {
        await using var f = new Fixture();
        await f.SeedAsync();
        Assert.True(await f.BootstrapAsync());
        await f.Db.Users.InsertOneAsync(new User { UserId = "admin", Role = UserRole.ADMIN });
        var replacement = TestUrl + "-replacement";
        Assert.IsType<OkObjectResult>(await f.Controller().Save(new SaveProductClaimWebhook { Url = replacement, Enabled = false, NotifyInternal = false }));
        var before = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        await f.SeedAsync();
        Assert.False(await f.BootstrapAsync());
        var after = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        Assert.Equal(before.ProtectedUrl, after.ProtectedUrl);
        Assert.Equal(replacement, f.Protection.CreateProtector(ProductClaimWebhookController.ProtectionPurpose).Unprotect(after.ProtectedUrl!));
        Assert.False(after.Enabled);
        Assert.False(after.NotifyInternal);
        var json = JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(await f.Controller().Get()).Value);
        Assert.Contains("key=********ment", json);
        Assert.DoesNotContain("replacement", json);
        var previewJson = JsonSerializer.Serialize(Assert.IsType<OkObjectResult>(await f.Controller(preview: true).Get()).Value);
        Assert.Contains("key=********\"", previewJson);
        Assert.DoesNotContain("key=********ment", previewJson);
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ExplicitEmptyDisabledConfigurationAlsoPreventsDefaultInitialization()
    {
        await using var f = new Fixture();
        await f.Db.Users.InsertOneAsync(new User { UserId = "admin", Role = UserRole.ADMIN });
        Assert.IsType<OkObjectResult>(await f.Controller().Save(new SaveProductClaimWebhook { Enabled = false }));
        await f.SeedAsync();
        Assert.False(await f.BootstrapAsync());
        var saved = (await f.Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
        Assert.False(saved.Enabled);
        Assert.Null(saved.ProtectedUrl);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task PreviewCannotConsumeProductionSeedOrChangeSharedConfiguration()
    {
        await using var f = new Fixture();
        await f.SeedAsync();
        Assert.False(await f.BootstrapAsync(preview: true));
        Assert.Equal(0, await f.Db.ProductAgentSettings.CountDocumentsAsync(_ => true));
        Assert.True(File.Exists(Path.Combine(f.SeedDirectory, "private.pem")));
        Assert.True(File.Exists(Path.Combine(f.SeedDirectory, "url.enc")));
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ConcurrentBootstrapsOnlyInitializeOnceAndInvalidSeedNeverChangesConfiguration()
    {
        await using var f = new Fixture();
        await f.SeedAsync("https://example.test/not-a-wecom-webhook");
        await Assert.ThrowsAsync<InvalidOperationException>(() => f.BootstrapAsync());
        Assert.Equal(0, await f.Db.ProductAgentSettings.CountDocumentsAsync(_ => true));
        await f.SeedAsync();
        var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => f.BootstrapAsync()));
        Assert.Single(results.Where(x => x));
        Assert.Equal(1, await f.Db.ProductAgentSettings.CountDocumentsAsync(_ => true));
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task PreviouslyBlockedNoticeIsNotReplayedWhenNewClaimsCanSend()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Db.ProductInitiations.InsertOneAsync(new ProductInitiation
        {
            Id = "already-notified-manually",
            TCode = "T3.51.2",
            ClaimNotification = new ProductClaimNotification
            {
                Status = "blocked",
                Error = "当前实例已停用共享后台任务",
            },
        });
        await f.AddPendingAsync();

        await f.ProcessTAsync();
        await f.ProcessTAsync();

        var old = await f.Db.ProductInitiations.Find(x => x.Id == "already-notified-manually").SingleAsync();
        Assert.Equal("blocked", old.ClaimNotification!.Status);
        Assert.Equal("当前实例已停用共享后台任务", old.ClaimNotification.Error);
        Assert.Equal(0, old.ClaimNotification.Attempts);
        var current = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal("sent", current.ClaimNotification!.Status);
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        Assert.DoesNotContain("T3.51.2", payload.RootElement.GetProperty("text").GetProperty("content").GetString()!);
    }


    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task IssuanceControllerSendsAfterPersistenceWithoutRunningWorker(bool formal)
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Db.ProductInitiations.InsertOneAsync(new ProductInitiation {
            Id = "t", ProductId = "product", AppName = "测试应用", PlanName = "通知链路自测",
            CreatedBy = "admin", Status = formal ? "approved" : "decision_pending",
            TCode = formal ? "T1.0.0" : null, ReviewPassed = true, OwnerId = "owner", OwnerName = "负责人",
        });
        var controller = f.ProductController();
        IActionResult response = formal
            ? await controller.CreateRelease("product", new CreateReleaseRequest {
                InitiationId = "t", OwnerId = "owner", TeamMemberIds = new() { "owner" },
                PlannedReleaseAt = DateTime.UtcNow, PlannedTrainingMinutes = 0, NoTapdLinks = true,
            })
            : await controller.DecideInitiation("t", new InitiationDecisionRequest { ReviewMeetingRequired = false });
        var ok = Assert.IsType<OkObjectResult>(response);
        Assert.Contains("\"sent\"", JsonSerializer.Serialize(ok.Value));
        Assert.Single(f.Http.Bodies);
        var saved = formal
            ? (await f.Db.ProductReleases.Find(_ => true).SingleAsync()).ClaimNotification
            : (await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync()).ClaimNotification;
        Assert.Equal("sent", saved!.Status);
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ProviderFailureDoesNotUndoIssuedNumberAndNeverAutomaticallyRetries()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        f.Http.Body = "{\"errcode\":40031}";
        await f.Db.ProductInitiations.InsertOneAsync(new ProductInitiation {
            Id = "t", ProductId = "product", AppName = "测试应用", PlanName = "失败保号自测",
            CreatedBy = "admin", Status = "decision_pending", ReviewPassed = true, OwnerId = "owner",
        });
        Assert.IsType<OkObjectResult>(await f.ProductController().DecideInitiation("t", new InitiationDecisionRequest()));
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.False(string.IsNullOrWhiteSpace(saved.TCode));
        Assert.Equal("failed", saved.ClaimNotification!.Status);
        Assert.Contains("40031", saved.ClaimNotification.Error);
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task ManualSendWorksWithoutWorkerAndConcurrentClicksOnlyDeliverOnce()
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.AddPendingAsync();
        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => f.Controller().Resend("T", "t")));
        Assert.Contains(responses, result => result is OkObjectResult);
        Assert.Single(f.Http.Bodies);
        var saved = await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync();
        Assert.Equal("sent", saved.ClaimNotification!.Status);
        Assert.Equal(1, saved.ClaimNotification.Attempts);
        Assert.IsType<ConflictObjectResult>(await f.Controller().Resend("T", "t"));
        await f.ProcessTAsync();
        Assert.Single(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("unknown")]
    [InlineData("blocked")]
    [InlineData("sent")]
    [InlineData("cancelled")]
    public async Task ManualSendDoesNotReplayUnsafeOrHistoricalRecords(string status)
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.AddPendingAsync();
        await f.Db.ProductInitiations.UpdateOneAsync(x => x.Id == "t",
            Builders<ProductInitiation>.Update.Set(x => x.ClaimNotification!.Status, status));
        Assert.IsType<ConflictObjectResult>(await f.Controller().Resend("T", "t"));
        Assert.Empty(f.Http.Bodies);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task DirectDebugSendsImmediatelyAndFailedRetryReportsProviderErrorCode()
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true, DebugMode = true });
        await f.AddPendingAsync();
        f.Http.Body = "{\"errcode\":40031,\"errmsg\":\"sensitive provider detail\"}";
        var failure = Assert.IsType<ConflictObjectResult>(await f.Controller().DebugNotify("T", "t"));
        Assert.Contains("40031", JsonSerializer.Serialize(failure.Value));
        Assert.DoesNotContain("sensitive provider detail", JsonSerializer.Serialize(failure.Value));
        Assert.Single(f.Http.Bodies);
        f.Http.Body = "{\"errcode\":0}";
        Assert.IsType<OkObjectResult>(await f.Controller().Retry("T", "t"));
        Assert.Equal(2, f.Http.Bodies.Count);
        Assert.Equal("sent", (await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync()).ClaimNotification!.Status);
    }

    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Fact]
    public async Task InvalidProtectionKeyReportsActionableFailureWithoutOutboundRequest()
    {
        await using var f = new Fixture();
        await f.EnableAsync(); await f.AddPendingAsync();
        var otherKey = new EphemeralDataProtectionProvider().CreateProtector(ProductClaimWebhookController.ProtectionPurpose).Protect(TestUrl);
        await f.Db.ProductAgentSettings.UpdateOneAsync(_ => true,
            Builders<ProductAgentSettings>.Update.Set(x => x.ClaimWebhook.ProtectedUrl, otherKey));
        var failed = Assert.IsType<ConflictObjectResult>(await f.Controller().Resend("T", "t"));
        Assert.Contains("重新保存", JsonSerializer.Serialize(failed.Value, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }));
        Assert.Empty(f.Http.Bodies);
        Assert.Equal("T1.2.3", (await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync()).TCode);
    }


    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData(null, "automatic")]
    [InlineData("   ", "automatic")]
    [InlineData("https://example.test/stored-t-plan", "automatic")]
    [InlineData(null, "debug")]
    [InlineData(null, "resend")]
    public async Task FormalNoticeKeepsRecognizedPlanUrlAcrossParseSaveSnapshotAndDelivery(string? storedUrl, string dispatch)
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        if (dispatch != "automatic")
            await f.Controller().Save(new SaveProductClaimWebhook { Enabled = true, DebugMode = true });
        var source = new ProductInitiation {
            Id = "t", ProductId = "product", AppName = "测试应用", TCode = "T1.0.0",
            PlanName = "测试应用T1.0.0（方案链接回归）", PlanUrl = storedUrl,
            Status = "approved", CreatedBy = "admin", OwnerId = "owner",
        };
        await f.Db.ProductInitiations.InsertOneAsync(source);
        const string pastedUrl = "https://example.test/pasted-plan?version=1&source=notice";
        var expectedUrl = string.IsNullOrWhiteSpace(storedUrl) ? pastedUrl : storedUrl.Trim();
        var controller = f.ProductController();
        var parsed = Assert.IsType<OkObjectResult>(await controller.ParseProductVersionMessage(
            new ParseProductVersionMessageRequest { Kind = "formal",
                Text = $"【版本上线】\n产品方案名称：{source.PlanName}\n方案地址：{pastedUrl}" }));
        var result = JsonSerializer.SerializeToElement(Assert.IsType<ApiResponse<object>>(parsed.Value).Data,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("result");
        Assert.Equal("t", result.GetProperty("matchedInitiationId").GetString());
        Assert.Equal(expectedUrl, result.GetProperty("planUrl").GetString());
        var savedResponse = Assert.IsType<OkObjectResult>(await controller.CreateRelease("product", new CreateReleaseRequest {
            InitiationId = "t", PlanUrl = pastedUrl, OwnerId = "owner", TeamMemberIds = new() { "owner" },
            PlannedReleaseAt = DateTime.UtcNow, PlannedTrainingMinutes = 0, NoTapdLinks = true,
        }));
        var release = Assert.IsType<ProductRelease>(Assert.IsType<ApiResponse<object>>(savedResponse.Value).Data);
        Assert.Equal(expectedUrl, release.PlanUrl);
        var snapshot = JsonSerializer.Deserialize<ProductRelease>(release.ClaimNotification!.Snapshot)!;
        Assert.Equal(expectedUrl, snapshot.PlanUrl);
        Assert.Equal(storedUrl, (await f.Db.ProductInitiations.Find(x => x.Id == "t").SingleAsync()).PlanUrl);
        if (dispatch != "automatic")
        {
            Assert.Empty(f.Http.Bodies);
            Assert.IsType<OkObjectResult>(dispatch == "debug"
                ? await f.Controller().DebugNotify("V", release.Id)
                : await f.Controller().Resend("V", release.Id));
        }
        using var payload = JsonDocument.Parse(Assert.Single(f.Http.Bodies));
        var content = payload.RootElement.GetProperty("text").GetProperty("content").GetString()!;
        Assert.Contains("方案地址：" + expectedUrl, content);
        Assert.Contains(release.VCode, content);
        var copied = Assert.IsType<OkObjectResult>(await controller.GetReleaseCopyTemplate(release.Id));
        var copy = JsonSerializer.SerializeToElement(Assert.IsType<ApiResponse<object>>(copied.Value).Data,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("text").GetString()!;
        Assert.Contains("方案地址：" + expectedUrl, copy);
    }


    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    [Theory]
    [InlineData("internal")]
    [InlineData("formal")]
    public async Task ProductEndpointRecognizesMultilinePlanFieldsWithoutSendingOrIssuing(string kind)
    {
        await using var f = new Fixture();
        await f.EnableAsync();
        var response = Assert.IsType<OkObjectResult>(await f.ProductController().ParseProductVersionMessage(
            new ParseProductVersionMessageRequest { Kind = kind,
                Text = "**产品方案名称**：\n[方案识别回归](https://example.test/title)\n**方案地址：**\nhttps://example.test/explicit" }));
        var result = JsonSerializer.SerializeToElement(Assert.IsType<ApiResponse<object>>(response.Value).Data,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)).GetProperty("result");
        Assert.Equal("方案识别回归", result.GetProperty("planName").GetString());
        Assert.Equal("https://example.test/explicit", result.GetProperty("planUrl").GetString());
        Assert.Equal(0, await f.Db.ProductInitiations.CountDocumentsAsync(_ => true));
        Assert.Equal(0, await f.Db.ProductReleases.CountDocumentsAsync(_ => true));
        Assert.Empty(f.Http.Bodies);
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly MongoClient client;
        private readonly string name = "product_webhook_test_" + Guid.NewGuid().ToString("N");
        private ServiceProvider? deliveryServices;
        public ServiceProvider Services => deliveryServices ??= new ServiceCollection()
            .AddSingleton(Db).AddSingleton(Protection).AddSingleton<IHttpClientFactory>(Http)
            .AddSingleton(BuildConfiguration(false)).BuildServiceProvider();
        public MongoDbContext Db { get; }
        public IDataProtectionProvider Protection { get; } = new EphemeralDataProtectionProvider();
        public FakeHttp Http { get; } = new();
        public string SeedDirectory { get; } = Path.Combine(Path.GetTempPath(), "claim-webhook-test-" + Guid.NewGuid().ToString("N"));
        public async Task SeedAsync(string url = TestUrl)
        {
            Directory.CreateDirectory(SeedDirectory);
            using var rsa = RSA.Create(2048);
            await File.WriteAllTextAsync(Path.Combine(SeedDirectory, "private.pem"), rsa.ExportPkcs8PrivateKeyPem());
            await File.WriteAllBytesAsync(Path.Combine(SeedDirectory, "url.enc"), rsa.Encrypt(Encoding.UTF8.GetBytes(url), RSAEncryptionPadding.OaepSHA256));
        }
        public Task<bool> BootstrapAsync(bool preview = false) => ProductClaimWebhookBootstrap.TryInitializeAsync(Db, Protection,
            BuildConfiguration(preview), SeedDirectory);
        public Fixture()
        {
            var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27018";
            client = new MongoClient(connection); Db = new MongoDbContext(connection, name);
        }
        public async Task EnableAsync()
        {
            await Db.Products.InsertOneAsync(new Product { Id = "product", Name = "测试应用", Grade = "application" });
            await Db.Users.InsertManyAsync(new[] { new User { UserId = "admin", Role = UserRole.ADMIN }, new User { UserId = "owner", DisplayName = "负责人", MiduoSsoSubjectHash = "verified-binding" }, new User { UserId = "member", DisplayName = "项目成员" } });
            Assert.IsType<OkObjectResult>(await Controller().Save(new SaveProductClaimWebhook { Url = TestUrl, Enabled = true }));
        }
        public async Task RememberOwnerAsync(bool mobileOnly = false)
        {
            var owner = await Db.Users.Find(x => x.UserId == "owner").SingleAsync();
            await ProductClaimMentionIdentity.RememberAsync(Db, owner, mobileOnly ? null : "verified.owner", "13800000001", Protection);
        }
        public ProductClaimWebhookController Controller(bool admin = true, bool preview = false)
        {
            var configuration = BuildConfiguration(preview);
            return new(Db, Protection, configuration, Services) { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim("sub", admin ? "admin" : "member") }, "test")) } } };
        }
        private static IConfiguration BuildConfiguration(bool preview) => new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["CDS_PROJECT_ID"] = preview ? "prd-agent" : null,
                [PrdAgent.Infrastructure.Security.DeploymentAuthority.DeploymentIdentityKey] = "claim-webhook:test",
                [PrdAgent.Infrastructure.Security.DeploymentAuthority.SharedScheduledWorkEnabledKey] = "true",
            }).Build();
        public ProductAgentController ProductController() => new(Db, NullLogger<ProductAgentController>.Instance,
            null!, null!, null!, null!, null!, null!)
        {
            ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    RequestServices = Services,
                    User = new ClaimsPrincipal(new ClaimsIdentity(new[] {
                        new Claim("sub", "admin"), new Claim("isRoot", "1"),
                        new Claim("permissions", PrdAgent.Core.Security.AdminPermissionCatalog.Super),
                    }, "test")),
                },
            },
        };
        public async Task AddPendingAsync()
        {
            var item = new ProductInitiation { Id = "t", TCode = "T1.2.3", OwnerId = "owner", OwnerName = "负责人", PlanName = "测试方案" };
            item.ClaimNotification = await ProductClaimNotificationQueue.CreateAsync(Db, item, item.OwnerId, false, true);
            await Db.ProductInitiations.InsertOneAsync(item);
        }
        public async Task ProcessTAsync()
        {
            using var services = new ServiceCollection().AddSingleton(Db).AddSingleton(Protection).AddSingleton<IHttpClientFactory>(Http).BuildServiceProvider();
            var config = (await Db.ProductAgentSettings.Find(_ => true).SingleAsync()).ClaimWebhook;
            await ProductClaimWebhookWorker.ProcessAsync(Db.ProductInitiations, config, false, services, CancellationToken.None);
        }
        public async ValueTask DisposeAsync()
        {
            deliveryServices?.Dispose();
            await client.DropDatabaseAsync(name);
            if (Directory.Exists(SeedDirectory)) Directory.Delete(SeedDirectory, recursive: true);
        }
    }

    private sealed class FakeHttp : HttpMessageHandler, IHttpClientFactory
    {
        public List<string> Bodies { get; } = new();
        public string Body { get; set; } = "{\"errcode\":0}";
        public HttpStatusCode Result { get; set; } = HttpStatusCode.OK;
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Bodies.Add(await request.Content!.ReadAsStringAsync(cancellationToken));
            return new(Result) { Content = new StringContent(Body) };
        }
    }
}
