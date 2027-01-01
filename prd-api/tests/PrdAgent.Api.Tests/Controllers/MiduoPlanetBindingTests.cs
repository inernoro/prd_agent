using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Infrastructure.Database;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public class MiduoPlanetBindingTests
{
    [Theory]
    [InlineData("null")]
    [InlineData("false")]
    [InlineData("0")]
    [InlineData("-2")]
    [InlineData("2.5")]
    [InlineData("\" \"")]
    [InlineData("\"000\"")]
    [InlineData("\" abc\"")]
    [InlineData("{}")]
    public void InvalidIdNeverBecomesAnIdentity(string id)
    {
        using var doc = JsonDocument.Parse("{\"return_code\":0,\"return_data\":{\"valid\":true,\"userId\":" + id + "}}");
        Assert.Null(MiduoPlanetIdentity.VerifiedIdHash(doc.RootElement, "https://example.test", "app"));
    }

    [Fact]
    public void IdIsScopedToProviderAndApplication()
    {
        using var doc = JsonDocument.Parse("""{"return_code":0,"return_data":{"valid":true,"userId":12345}}""");
        var id = MiduoPlanetIdentity.VerifiedIdHash(doc.RootElement, "https://one.test", "app");
        Assert.NotNull(id);
        Assert.NotEqual(id, MiduoPlanetIdentity.VerifiedIdHash(doc.RootElement, "https://two.test", "app"));
        Assert.NotEqual(id, MiduoPlanetIdentity.VerifiedIdHash(doc.RootElement, "https://one.test", "other"));
    }

    [Fact]
    public async Task ResolveBoundIdChecksBothDirectionsAndNeverCreatesAnAccount()
    {
        static IAsyncCursor<T> Batch<T>(params T[] rows)
        {
            var cursor = new Mock<IAsyncCursor<T>>();
            cursor.SetupGet(c => c.Current).Returns(rows);
            cursor.SetupSequence(c => c.MoveNextAsync(It.IsAny<CancellationToken>())).ReturnsAsync(true).ReturnsAsync(false);
            return cursor.Object;
        }
        var users = new Mock<IMongoCollection<User>>();
        var indexes = new Mock<IMongoIndexManager<User>>();
        users.SetupGet(c => c.Indexes).Returns(indexes.Object);
        var partial = new BsonDocument("MiduoSsoUserIdHash", new BsonDocument("$type", "string"));
        BsonDocument Unique(string field) => new()
        {
            { "unique", true }, { "key", new BsonDocument(field, 1) }, { "partialFilterExpression", partial }
        };
        indexes.Setup(i => i.ListAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(() => Batch(Unique("MiduoSsoUserIdHash"), Unique("MiduoSsoSubjectHash")));
        var owner = new User { UserId = "local", MiduoSsoSubjectType = "mobile", MiduoSsoSubjectHash = "phone",
            MiduoSsoUserIdHash = "bound" };
        var matches = new[] { owner };
        users.Setup(c => c.FindAsync(It.IsAny<FilterDefinition<User>>(), It.IsAny<FindOptions<User, User>>(),
            It.IsAny<CancellationToken>())).ReturnsAsync(() => Batch(matches));
        Task<MiduoBindingDecision> Resolve(string? phone = null, string id = "bound") =>
            MiduoPlanetIdentity.ResolveAsync(users.Object, "mobile", phone, id, _ => throw new InvalidOperationException(), default);

        var accepted = await Resolve();
        Assert.Same(owner, accepted.User);
        Assert.NotNull(accepted.Alert);
        Assert.Equal("bound_user_id", accepted.Outcome);
        Assert.Equal("matched", (await Resolve("phone")).Outcome);
        Assert.Equal("conflict", (await Resolve("other")).Outcome);
        Assert.Equal("conflict", (await Resolve("phone", "other")).Outcome);
        var original = new User { UserId = owner.UserId, MiduoSsoSubjectType = "mobile", MiduoSsoSubjectHash = "phone" };
        matches = [original];
        users.Setup(c => c.FindOneAndUpdateAsync(It.IsAny<FilterDefinition<User>>(), It.IsAny<UpdateDefinition<User>>(),
            It.IsAny<FindOneAndUpdateOptions<User, User>>(), It.IsAny<CancellationToken>())).ReturnsAsync(owner);
        var firstLink = await Resolve("phone");
        Assert.Equal("linked", firstLink.Outcome);
        Assert.Same(owner, firstLink.User);
        Assert.Equal("conflict", (await Resolve()).Outcome);
        matches = [owner];
        owner.Status = UserStatus.Disabled;
        Assert.Equal(ErrorCodes.ACCOUNT_DISABLED, (await Resolve()).Error);
        owner.Status = UserStatus.Active;
        owner.UserType = UserType.Bot;
        Assert.Equal(ErrorCodes.INVALID_CREDENTIALS, (await Resolve()).Error);
        matches = [owner, new User()];
        Assert.Equal("conflict", (await Resolve()).Outcome);
        matches = [];
        Assert.Equal("unbound", (await Resolve()).Outcome);
        matches = [original];
        indexes.Setup(i => i.ListAsync(It.IsAny<CancellationToken>())).ThrowsAsync(new TimeoutException());
        var phoneOnly = await Resolve("phone");
        Assert.Same(original, phoneOnly.User);
        Assert.NotNull(phoneOnly.Alert);
        Assert.Equal("SSO_BINDING_UNAVAILABLE", (await Resolve()).Error);
        users.Verify(c => c.FindOneAndUpdateAsync(It.IsAny<FilterDefinition<User>>(), It.IsAny<UpdateDefinition<User>>(),
            It.IsAny<FindOneAndUpdateOptions<User, User>>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task LoginLinksOnlyOnceAndEmptyMobileResolvesOnlyTheOriginalActiveHuman()
    {
        var connection = Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017";
        var name = "test_miduo_binding_" + Guid.NewGuid().ToString("N");
        var db = new MongoDbContext(connection, name);
        using var services = new ServiceCollection().BuildServiceProvider();
        var cfg = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["MiduoSso:Enabled"] = "true", ["MiduoSso:AppCode"] = "app",
            ["MiduoSso:BaseUrl"] = "https://one.test", ["MiduoSso:AppSecret"] = "test-secret",
            ["MiduoSso:RedirectUri"] = "https://map.test/login"
        }).Build();
        var sessions = new Mock<IAuthSessionService>();
        sessions.Setup(x => x.CreateRefreshSessionAsync(It.IsAny<string>(), "admin", It.IsAny<CancellationToken>()))
            .ReturnsAsync(("test-session", "test-refresh"));
        var ids = new Mock<IIdGenerator>();
        ids.Setup(x => x.GenerateIdAsync("user")).ReturnsAsync(() => Guid.NewGuid().ToString("N"));
        var writer = new MiduoPlanetSsoAuditWriter(db, NullLogger<MiduoPlanetSsoAuditWriter>.Instance);
        var notifications = new AdminNotificationEventService(db, new AdminPushDispatchSignal(), NullLogger<AdminNotificationEventService>.Instance);

        async Task<(ObjectResult Result, ApiRequestLog Audit)> Login(string mobile, string id = "fixture-user-A",
            bool valid = true, int code = 0, IMiduoPlanetSsoAuditWriter? auditWriter = null)
        {
            var json = JsonSerializer.Serialize(new { return_code = code, return_data = new { valid, mobile, userId = id } });
            using var client = new HttpClient(new StubResponse(json));
            var factory = new Mock<IHttpClientFactory>();
            factory.Setup(x => x.CreateClient("SafeOutbound")).Returns(client);
            var context = new DefaultHttpContext { RequestServices = services, TraceIdentifier = Guid.NewGuid().ToString("N") };
            var controller = new MiduoPlanetSsoController(Mock.Of<IUserService>(), Mock.Of<IJwtService>(), sessions.Object,
                ids.Object, db, cfg, factory.Object, NullLogger<MiduoPlanetSsoController>.Instance, auditWriter ?? writer, notifications, new DeploymentLoginPolicies(db, cfg))
            { ControllerContext = new ControllerContext { HttpContext = context } };
            var result = await controller.Login(new() { Token = "test-token", ClientType = "admin" }, default);
            var audit = await db.ApiRequestLogs.Find(x => x.RequestId == context.TraceIdentifier).SingleAsync();
            Assert.DoesNotContain("fixture-user-", audit.ResponseBody!);
            Assert.DoesNotContain("18600000000", audit.ResponseBody!);
            Assert.DoesNotContain("test-token", audit.ResponseBody!);
            return (Assert.IsAssignableFrom<ObjectResult>(result), audit);
        }

        try
        {
            const string mobile = "18600000000";
            // 无索引时原路径可用，但不能写入或信任备用绑定。
            var first = await Login(mobile);
            Assert.Equal(200, first.Result.StatusCode);
            Assert.Null((await db.Users.Find(_ => true).SingleAsync()).MiduoSsoUserIdHash);
            Assert.Equal(503, (await Login("")).Result.StatusCode);
            var linked = Builders<User>.Filter.Type(u => u.MiduoSsoUserIdHash, BsonType.String);
            foreach (var field in new[] { nameof(User.MiduoSsoUserIdHash), nameof(User.MiduoSsoSubjectHash) })
                await db.Users.Indexes.CreateOneAsync(new CreateIndexModel<User>(Builders<User>.IndexKeys.Ascending(field),
                    new CreateIndexOptions<User> { Unique = true, PartialFilterExpression = linked }));

            Assert.Equal(401, (await Login("")).Result.StatusCode);
            Assert.Equal(200, (await Login(mobile)).Result.StatusCode);
            var owner = await db.Users.Find(_ => true).SingleAsync();
            Assert.Equal(64, owner.MiduoSsoUserIdHash!.Length);
            Assert.DoesNotContain(owner.MiduoSsoUserIdHash, JsonSerializer.Serialize(owner));
            var fallback = await Login("");
            var response = Assert.IsType<ApiResponse<LoginResponse>>(Assert.IsType<OkObjectResult>(fallback.Result).Value);
            Assert.Equal(owner.UserId, response.Data!.User.UserId);
            using var evidence = JsonDocument.Parse(fallback.Audit.ResponseBody!);
            Assert.Equal("empty", evidence.RootElement.GetProperty("selectedFieldState").GetString());
            Assert.Equal("bound_user_id", evidence.RootElement.GetProperty("bindingDecision").GetString());
            Assert.Equal("recorded", evidence.RootElement.GetProperty("adminAlert").GetString());
            var alarm = await db.AdminNotifications.Find(x => x.Section == AdminNotificationSections.Admin
                && x.Message != null && x.Message.Contains(fallback.Audit.Id)).SingleAsync();
            Assert.Contains(fallback.Audit.RequestId!, alarm.Message!);
            Assert.DoesNotContain("fixture-user-A", alarm.Message!);
            Assert.DoesNotContain(mobile, alarm.Message!);

            Assert.Equal(401, (await Login("", "unknown")).Result.StatusCode);
            Assert.Equal(401, (await Login("", valid: false)).Result.StatusCode);
            Assert.Equal(502, (await Login("", code: 401)).Result.StatusCode);
            Assert.Equal(401, (await Login("186****0000")).Result.StatusCode);
            Assert.Equal(401, (await Login(mobile, "fixture-user-B")).Result.StatusCode);
            Assert.Equal(401, (await Login("18600000001")).Result.StatusCode);
            Assert.Equal(owner.MiduoSsoUserIdHash, (await db.Users.Find(_ => true).SingleAsync()).MiduoSsoUserIdHash);

            var broken = new Mock<IMiduoPlanetSsoAuditWriter>();
            broken.Setup(x => x.BeginAsync(It.IsAny<ApiRequestLog>())).Returns<ApiRequestLog>(writer.BeginAsync);
            broken.Setup(x => x.CompleteAsync(It.IsAny<ApiRequestLog>())).Returns<ApiRequestLog>(
                log => log.Status == "running" ? writer.CompleteAsync(log) : Task.FromResult(false));
            Assert.Equal(503, (await Login("", auditWriter: broken.Object)).Result.StatusCode);

            await db.Users.UpdateOneAsync(x => x.UserId == owner.UserId, Builders<User>.Update.Set(x => x.Status, UserStatus.Disabled));
            Assert.Equal(403, (await Login("")).Result.StatusCode);
            await db.Users.UpdateOneAsync(x => x.UserId == owner.UserId,
                Builders<User>.Update.Set(x => x.Status, UserStatus.Active).Set(x => x.UserType, UserType.Bot));
            Assert.Equal(401, (await Login("")).Result.StatusCode);
            sessions.Verify(x => x.CreateRefreshSessionAsync(owner.UserId, "admin", It.IsAny<CancellationToken>()), Times.Exactly(3));
            ids.Verify(x => x.GenerateIdAsync("user"), Times.Once);
        }
        finally
        {
            await new MongoClient(connection).DropDatabaseAsync(name);
        }
    }

    private sealed class StubResponse(string json) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json) });
    }
}
