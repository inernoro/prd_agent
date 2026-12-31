using System.Collections.Concurrent;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Services.AccountAudit;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using Xunit;

namespace PrdAgent.Api.Tests.Services;

public sealed class AccountAuditTests
{
    private static readonly AuditIdentity Admin = new("actor-a", "actor-a", "map", "session-ref");
    private static AccountAuditEvent Request(string action) => new(AccountAuditEvent.NewId(),
        AccountAuditEvent.NewId(), null, AccountAuditEvent.NewId(), DateTime.UtcNow, Admin,
        action, "request", "received", "users.write");

    private sealed class Journal : IAccountLedger
    {
        public string? FailStage { get; set; }
        public readonly ConcurrentDictionary<string, AccountAuditEvent> Entries = new();

        public Task AppendAsync(AccountAuditEvent entry, CancellationToken ct)
        {
            if (entry.Stage == FailStage) throw new LedgerUnavailableException();
            Assert.Equal(entry, Entries.GetOrAdd(entry.EventId, entry));
            return Task.CompletedTask;
        }

        public Task<AuditPage> ReadAsync(AuditQuery query, CancellationToken ct)
            => throw new NotSupportedException();
    }

    private static Mock<ICacheManager> Cache()
    {
        var cache = new Mock<ICacheManager>();
        var plans = new ConcurrentDictionary<string, AccountPlan>();
        cache.Setup(x => x.SetAsync(It.IsAny<string>(), It.IsAny<AccountPlan>(), It.IsAny<TimeSpan?>()))
            .Callback<string, AccountPlan, TimeSpan?>((key, value, _) => plans[key] = value)
            .Returns(Task.CompletedTask);
        cache.Setup(x => x.GetAsync<AccountPlan>(It.IsAny<string>()))
            .Returns((string key) => Task.FromResult<AccountPlan?>(plans.GetValueOrDefault(key)));
        return cache;
    }

    private static async Task<AccountPlan> Plan(AccountChanges changes, ICacheManager cache,
        AccountAuditEvent request, params string[] targets)
    {
        var review = await changes.PrepareAsync(request, request.Action, targets, default);
        Assert.NotNull(review);
        var plan = await cache.GetAsync<AccountPlan>(AccountChanges.PlanKey(review!.OperationId));
        return Assert.IsType<AccountPlan>(plan);
    }

    [Fact]
    public async Task OriginIsNeverInferredFromHeadersLegacySessionsOrAnotherPrincipal()
    {
        var cache = Cache();
        var http = new DefaultHttpContext();
        http.Request.Headers["X-Client-Id"] = "actor-a";
        http.Request.Headers["X-AI-Impersonate"] = "actor-a";
        http.User = new ClaimsPrincipal(new ClaimsIdentity(new Claim[]
        {
            new("sub", "viewer-b"), new("clientType", "admin"), new("sessionKey", "private-session")
        }, "jwt"));
        var old = await AuditSessions.ResolveAsync(http, cache.Object);
        Assert.Equal("unknown", old.ActorId);
        Assert.DoesNotContain("private-session", JsonSerializer.Serialize(old));
        var session = new AuthRefreshSession { UserId = "viewer-b", ClientType = "admin", SessionKey = "private-session" };
        cache.Setup(c => c.GetAsync<AuthRefreshSession>(It.IsAny<string>())).ReturnsAsync(session);
        Assert.Equal("legacy", (await AuditSessions.ResolveAsync(http, cache.Object)).Source);
        session.OriginUserId = "viewer-b";
        Assert.Equal("viewer-b", (await AuditSessions.ResolveAsync(http, cache.Object)).ActorId);
        ((ClaimsIdentity)http.User.Identity!).AddClaim(new Claim("authType", AuditSessions.View));
        http.Features.Set(new ViewGrant("actor-a", "viewer-b", "private-parent", 1, DateTime.UtcNow.AddMinutes(1), "event", "operation"));
        var view = await AuditSessions.ResolveAsync(http, cache.Object);
        Assert.Equal("actor-a", view.ActorId);
        Assert.Equal("viewer-b", view.EffectiveId);
        Assert.Equal("event", view.GrantId);
        Assert.DoesNotContain("private-", JsonSerializer.Serialize(view));
        http.Features.Set(new ViewGrant("actor-a", "viewer-b", "parent", 1, DateTime.UtcNow.AddMinutes(-1), "event", "operation"));
        Assert.Equal("unknown", (await AuditSessions.ResolveAsync(http, cache.Object)).ActorId);
        http.User.AddIdentity(new ClaimsIdentity(new Claim[] { new("sub", "actor-c") }, "other"));
        Assert.Equal("unverified", (await AuditSessions.ResolveAsync(http, cache.Object)).Source);
    }

    [Fact]
    public void OldClientsCannotExecuteWithoutExactSessionActionAndList()
    {
        var req = Request(AccountChanges.Remove);
        var plan = new AccountPlan(req.OperationId, req.EventId, Admin, req.Action, "review",
            DateTime.UtcNow.AddMinutes(1), new() { ["b"] = "snapshot" });
        Assert.True(AccountChanges.Matches(plan, req, "review", ["b"]));
        Assert.False(AccountChanges.Matches(null, req, null, ["b"]));
        Assert.False(AccountChanges.Matches(plan, req, null, ["b"]));
        Assert.False(AccountChanges.Matches(plan, req, "review", ["b", "c"]));
        Assert.False(AccountChanges.Matches(plan, req with { Identity = Admin with { SessionRef = "other" } }, "review", ["b"]));
        Assert.False(AccountChanges.Matches(plan, req with { Action = AccountChanges.Restore }, "review", ["b"]));
        Assert.False(AccountChanges.Matches(plan with { ExpiresAt = DateTime.UtcNow.AddMinutes(-1) }, req, "review", ["b"]));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    public async Task RemovalRestoreAndRedeliveryKeepTheSameIdentityAndLaterBusinessData()
    {
        Assert.False(string.IsNullOrEmpty(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")));
        await using var mongo = await RunMongoFixture.CreateAsync("account_receipts");
        var db = mongo.Db;
        var cache = Cache();
        var journal = new Journal();
        var roles = new Mock<ISystemRoleCacheService>();
        AccountChanges Service() => new(db, journal, cache.Object, roles.Object, NullLogger<AccountChanges>.Instance);
        var changes = Service();
        await db.Users.InsertManyAsync([
            new User { UserId = "actor-a", Username = "a", Role = UserRole.ADMIN },
            new User { UserId = "viewer-b", Username = "b", PermAllow = ["access"], SystemRoleKey = "qa",
                PasswordHash = "never-record-this", Status = UserStatus.Active },
            new User { UserId = "observer-c", Username = "c", Role = UserRole.ADMIN }
        ]);
        await db.GroupMembers.InsertOneAsync(new GroupMember { GroupId = "project", UserId = "viewer-b" });
        var req = Request(AccountChanges.Remove);
        var plan = await Plan(changes, cache.Object, req, "viewer-b", "actor-a", "observer-c", "missing");
        journal.FailStage = "intent";
        var offline = await changes.ApplyAsync(plan, req, default);
        Assert.All(offline.Items, item => Assert.Contains(item.Result, new[] { "unconfirmed", "notAttempted" }));
        Assert.Null((await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync()).Removal);
        journal.FailStage = null;
        var result = await changes.ApplyAsync(plan, req, default);
        Assert.Equal(1, result.DeletedCount);
        Assert.Equal(new[] { "removed", "self", "protected", "missing" }, result.Items.Select(i => i.Result));
        Assert.Equal("replayed", (await changes.ApplyAsync(plan, req, default)).Items[0].Result);
        var removed = await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync();
        Assert.NotNull(removed.Removal);
        Assert.Equal(UserStatus.Disabled, removed.Status);
        var receipt = Assert.Single(journal.Entries.Values.Where(e => e.Result == "removed"));
        Assert.Equal("actor-a", receipt.Identity.ActorId);
        Assert.Equal(req.EventId, journal.Entries[receipt.ParentId!].ParentId);
        Assert.DoesNotContain("never-record-this", JsonSerializer.Serialize(journal.Entries.Values));
        await db.Users.UpdateOneAsync(u => u.UserId == "observer-c", Builders<User>.Update.Set(u => u.DisplayName, "later"));
        var restore = Request(AccountChanges.Restore);
        var review = await Plan(changes, cache.Object, restore, "viewer-b");
        journal.FailStage = "completion";
        Assert.Equal("pending", (await changes.ApplyAsync(review, restore, default)).Items[0].Result);
        var after = await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync();
        Assert.NotNull(after.PendingAccountAudit);
        Assert.Null(after.Removal);
        Assert.Equal(UserStatus.Active, after.Status);
        Assert.Equal("qa", after.SystemRoleKey);
        Assert.Contains("access", after.PermAllow!);
        Assert.NotNull(after.SessionValidFrom);
        Assert.Equal(restore.OperationId, after.AccountRevision);
        Assert.Equal("later", (await db.Users.Find(u => u.UserId == "observer-c").SingleAsync()).DisplayName);
        Assert.True(await db.GroupMembers.Find(m => m.GroupId == "project" && m.UserId == after.UserId).AnyAsync());
        journal.FailStage = null;
        await Service().DrainAsync(default);
        Assert.Equal("restored", journal.Entries[after.PendingAccountAudit!.EventId].Result);
        Assert.Null((await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync()).PendingAccountAudit);
        Assert.Equal("changed", (await changes.ApplyAsync(plan, req, default)).Items[0].Result);
        var one = Request(AccountChanges.Remove);
        var two = Request(AccountChanges.Remove);
        var p1 = await Plan(changes, cache.Object, one, "viewer-b");
        var p2 = await Plan(changes, cache.Object, two, "viewer-b");
        var competing = await Task.WhenAll(changes.ApplyAsync(p1, one, default), changes.ApplyAsync(p2, two, default));
        Assert.Equal(1, competing.Sum(r => r.DeletedCount));
    }
}
