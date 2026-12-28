using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using MongoDB.Bson;
using MongoDB.Bson.Serialization;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using Xunit;

namespace PrdAgent.Api.Tests.Controllers;

public sealed class EmergencyPasswordLoginTests
{
    private static User Member() => new()
    {
        UserId = "member", Username = "member-account", MiduoSsoSubjectType = "mobile", MiduoSsoSubjectHash = "phone-hash",
        MiduoSsoDisplayNameSnapshot = "member-test", PasswordHash = "fixture-password-hash",
        EmergencyPasswordIdentity = "external", EmergencyPasswordUntil = DateTime.UtcNow.AddHours(1),
        EmergencyPasswordGeneration = "approved"
    };

    [Fact]
    public void OnlyUnboundVerifiedEmptyMobileInSsoOnlyAdminFlowOffersPassword()
    {
        Assert.True(EmergencyPasswordLogin.CanOffer("admin", true, true, "id", "unbound"));
        Assert.False(EmergencyPasswordLogin.CanOffer("desktop", true, true, "id", "unbound"));
        Assert.False(EmergencyPasswordLogin.CanOffer("admin", false, true, "id", "unbound"));
        Assert.False(EmergencyPasswordLogin.CanOffer("admin", true, false, "id", "unbound"));
        Assert.False(EmergencyPasswordLogin.CanOffer("admin", true, true, null, "unbound"));
        foreach (var outcome in new[] { "conflict", "bound_user_id", "index_unavailable", "disabled" })
            Assert.False(EmergencyPasswordLogin.CanOffer("admin", true, true, "id", outcome));
    }

    [Fact]
    public void NameNeverAuthorizesAnUnapprovedOrDifferentPrincipal()
    {
        var account = Member();
        Assert.True(EmergencyPasswordLogin.Approved(account, "external"));
        Assert.False(EmergencyPasswordLogin.Approved(account, "other"));
        account.EmergencyPasswordUntil = DateTime.UtcNow.AddSeconds(-1);
        Assert.False(EmergencyPasswordLogin.Approved(account, "external"));
        account.EmergencyPasswordIdentity = null;
        account.EmergencyPasswordUntil = null;
        account.EmergencyPasswordGeneration = null;
        Assert.False(EmergencyPasswordLogin.Approved(account, "external"));
        Assert.Equal(0, EmergencyPasswordLogin.Remaining(account));
    }

    [Fact]
    public void EvidenceIsProtectedAndScopedToOneUserAndSettingsVersion()
    {
        using var services = new ServiceCollection().AddSingleton<IDataProtectionProvider>(
            new EphemeralDataProtectionProvider()).BuildServiceProvider();
        var offer = new DefaultHttpContext { RequestServices = services };
        var version = DateTime.UtcNow;
        EmergencyPasswordLogin.Offer(offer, "audit", "external", Member(), version);
        var header = offer.Response.Headers.SetCookie.Single()!;
        Assert.Contains("httponly", header, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", header, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", header, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("max-age=300", header, StringComparison.OrdinalIgnoreCase);
        var request = new DefaultHttpContext { RequestServices = services };
        Assert.Null(EmergencyPasswordLogin.Read(request, version));
        request.Request.Headers.Cookie = header.Split(';')[0];
        var retry = Assert.IsType<EmergencyPasswordLogin.Evidence>(EmergencyPasswordLogin.Read(request, version));
        Assert.False(retry.MatchesUsername("another-account"));
        Assert.True(retry.MatchesUsername("member-account"));
        var result = EmergencyPasswordLogin.Read(request, version);
        Assert.Equal("audit", result?.AuditId);
        Assert.Equal("member", result?.UserId);
        Assert.Equal("phone-hash", result?.SubjectHash);
        Assert.Null(EmergencyPasswordLogin.Read(request, version.AddSeconds(1)));
        request.Request.Headers.Cookie = header.Split(';')[0] + "bad";
        Assert.Null(EmergencyPasswordLogin.Read(request, version));
    }

    [Theory]
    [InlineData("access")]
    [InlineData("users.write")]
    [InlineData("super")]
    [InlineData("settings.write")]
    public async Task OnlyOrdinaryMembersWithAdminAccessCanUseEmergencyLogin(string permission)
    {
        var permissions = new Mock<IAdminPermissionService>();
        permissions.Setup(x => x.GetEffectivePermissionsAsync("member", false, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { "access", permission });
        using var services = new ServiceCollection().AddSingleton(permissions.Object).BuildServiceProvider();
        Assert.Equal(permission == "access", await EmergencyPasswordLogin.CanUseAsync(new DefaultHttpContext { RequestServices = services }, Member(), default));
    }

    [Fact]
    public async Task OnlyActiveUnlinkedMembersCanConsumeAndCannotUnlockThemselves()
    {
        var user = Member();
        var users = new Mock<IMongoCollection<User>>(MockBehavior.Strict);
        Assert.True(EmergencyPasswordLogin.Eligible(user));
        for (int i = 0; i <= 3; i++)
        {
            user.EmergencyPasswordUses = i;
            Assert.Equal(3 - i, EmergencyPasswordLogin.Remaining(user));
        }
        Assert.Null(await EmergencyPasswordLogin.ConsumeAsync(users.Object, user, "req", default));
        Assert.False(await EmergencyPasswordLogin.UnlockAsync(users.Object, user, "external", user.UserId, "req", default));
        user.EmergencyPasswordUses = 0;
        user.MiduoSsoUserIdHash = "other";
        Assert.False(EmergencyPasswordLogin.Eligible(user));
        user = Member();
        user.UserType = UserType.Bot;
        Assert.False(EmergencyPasswordLogin.Eligible(user));
        user = Member();
        user.Status = UserStatus.Disabled;
        Assert.False(EmergencyPasswordLogin.Eligible(user));
        user = Member();
        user.Role = UserRole.ADMIN;
        Assert.False(EmergencyPasswordLogin.Eligible(user));
        Assert.DoesNotContain("EmergencyPassword", JsonSerializer.Serialize(user));
    }

    [Fact]
    public async Task AtomicWriteChecksGenerationPasswordAndQuotaAndAppendsAudit()
    {
        var users = new Mock<IMongoCollection<User>>(MockBehavior.Strict);
        var args = new RenderArgs<User>(BsonSerializer.LookupSerializer<User>(), BsonSerializer.SerializerRegistry);
        var updated = Member();
        updated.EmergencyPasswordUses = 3;
        users.Setup(x => x.FindOneAndUpdateAsync(It.IsAny<FilterDefinition<User>>(), It.IsAny<UpdateDefinition<User>>(),
            It.IsAny<FindOneAndUpdateOptions<User, User>>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((FilterDefinition<User> filter, UpdateDefinition<User> update, FindOneAndUpdateOptions<User, User> options, CancellationToken _) =>
            {
                var query = filter.Render(args);
                Assert.Contains("EmergencyPasswordGeneration", query.ToString());
                Assert.Contains("PasswordHash", query.ToString());
                Assert.Contains("EmergencyPasswordIdentity", query.ToString());
                Assert.Contains("EmergencyPasswordUntil", query.ToString());
                Assert.Contains("MiduoSsoSubjectHash", query.ToString());
                var alternatives = query["$or"].AsBsonArray;
                Assert.Equal(3, alternatives[1]["EmergencyPasswordUses"]["$lt"].AsInt32);
                Assert.False(alternatives[0]["EmergencyPasswordUses"]["$exists"].AsBoolean);
                var write = update.Render(args).AsBsonDocument;
                Assert.Equal(1, write["$inc"]["EmergencyPasswordUses"].AsInt32);
                Assert.Equal("req", write["$push"]["EmergencyPasswordHistory"]["$each"][0]["RequestId"].AsString);
                Assert.Equal(ReturnDocument.After, options.ReturnDocument);
                return updated;
            });
        Assert.Equal(0, await EmergencyPasswordLogin.ConsumeAsync(users.Object, Member(), "req", default));
    }

    [Fact]
    public async Task UnlockAndRefundAreGuardedAndAuditedAtomically()
    {
        var users = new Mock<IMongoCollection<User>>(MockBehavior.Strict);
        var args = new RenderArgs<User>(BsonSerializer.LookupSerializer<User>(), BsonSerializer.SerializerRegistry);
        var changes = new List<(BsonDocument Filter, BsonDocument Update)>();
        users.Setup(x => x.UpdateOneAsync(It.IsAny<FilterDefinition<User>>(), It.IsAny<UpdateDefinition<User>>(),
            It.IsAny<UpdateOptions>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((FilterDefinition<User> filter, UpdateDefinition<User> update, UpdateOptions _, CancellationToken _) =>
            {
                changes.Add((filter.Render(args), update.Render(args).AsBsonDocument));
                return new UpdateResult.Acknowledged(1, 1, null);
            });
        var member = Member();
        member.EmergencyPasswordUses = 3;
        Assert.True(await EmergencyPasswordLogin.UnlockAsync(users.Object, member, "external", "manager", "unlock", default));
        await EmergencyPasswordLogin.ReleaseAsync(users.Object, Member(), "login");
        var unlockFilter = changes[0].Filter;
        Assert.Contains(unlockFilter["$or"].AsBsonArray, clause => clause.AsBsonDocument.GetValue("EmergencyPasswordUses", -1).Equals(new BsonInt32(3)));
        Assert.Equal("external", changes[0].Update["$set"]["EmergencyPasswordIdentity"].AsString);
        Assert.True(changes[0].Update["$set"]["EmergencyPasswordUntil"].ToUniversalTime() > DateTime.UtcNow);
        Assert.Equal(0, changes[0].Update["$set"]["EmergencyPasswordUses"].AsInt32);
        Assert.False(string.IsNullOrWhiteSpace(changes[0].Update["$set"]["EmergencyPasswordGeneration"].AsString));
        Assert.Equal("manager", changes[0].Update["$push"]["EmergencyPasswordHistory"]["$each"][0]["ActorId"].AsString);
        Assert.Contains("EmergencyPasswordGeneration", changes[1].Filter.ToString());
        Assert.Contains("issue_failed", changes[1].Filter.ToString());
        Assert.Equal(-1, changes[1].Update["$inc"]["EmergencyPasswordUses"].AsInt32);
    }

    [Fact]
    [Trait("Category", "Integration")]
    public async Task ConcurrentAttemptsConsumeAtMostThreeAndUnlockInvalidatesOutstandingRequests()
    {
        var client = new MongoClient(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION") ?? "mongodb://127.0.0.1:27017");
        var db = client.GetDatabase("test_emergency_login_" + Guid.NewGuid().ToString("N"));
        try
        {
            var users = db.GetCollection<User>("users");
            var logs = db.GetCollection<ApiRequestLog>("logs");
            var account = Member();
            await users.InsertOneAsync(account);
            await logs.InsertOneAsync(new ApiRequestLog { Id = "audit", Direction = "outbound",
                Path = "/api/open/sso/validate-login-token", ErrorCode = "SSO_PROFILE_INCOMPLETE" });
            var claims = await Task.WhenAll(Enumerable.Range(0, 5).Select(i =>
                EmergencyPasswordLogin.ClaimAsync(logs, "audit", "req-" + i, default)));
            Assert.Single(claims, x => x);
            Assert.False(await EmergencyPasswordLogin.UnlockAsync(users, account, "external", "manager", "early", default));
            var attempts = await Task.WhenAll(Enumerable.Range(0, 10).Select(i =>
                EmergencyPasswordLogin.ConsumeAsync(users, account, "req-" + i, default)));
            Assert.Equal(new int?[] { 0, 1, 2 }, attempts.Where(x => x.HasValue).OrderBy(x => x));
            Assert.True(await EmergencyPasswordLogin.UnlockAsync(users, await users.Find(_ => true).SingleAsync(), "external", "manager", "unlock", default));
            Assert.Null(await EmergencyPasswordLogin.ConsumeAsync(users, account, "old", default));
            var unlocked = await users.Find(_ => true).SingleAsync();
            Assert.Equal(2, await EmergencyPasswordLogin.ConsumeAsync(users, unlocked, "new", default));
            await EmergencyPasswordLogin.ReleaseAsync(users, unlocked, "new");
            await EmergencyPasswordLogin.ReleaseAsync(users, unlocked, "new");
            var after = await users.Find(_ => true).SingleAsync();
            Assert.Equal(3, EmergencyPasswordLogin.Remaining(after));
            Assert.Equal(6, after.EmergencyPasswordHistory.Count);
        }
        finally { await client.DropDatabaseAsync(db.DatabaseNamespace.DatabaseName); }
    }
}
