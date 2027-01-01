using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using MongoDB.Driver;
using Moq;
using PrdAgent.Api.Controllers.Api;
using PrdAgent.Api.Controllers;
using PrdAgent.Api.Middleware;
using PrdAgent.Api.Models.Responses;
using PrdAgent.Api.Services.AccountAudit;
using PrdAgent.Api.Services.BackgroundTasks;
using PrdAgent.Api.Services;
using PrdAgent.Core.Interfaces;
using PrdAgent.Core.Models;
using PrdAgent.Core.Security;
using PrdAgent.Core.Services;
using PrdAgent.Infrastructure.Services.AssetStorage;
using PrdAgent.Infrastructure.Services;
using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net;
using System.Reflection;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text;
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
        public bool LoseReceipt { get; set; }
        public readonly ConcurrentDictionary<string, AccountAuditEvent> Entries = new();

        public Task AppendAsync(AccountAuditEvent entry, CancellationToken ct)
        {
            if (entry.Stage == FailStage) throw new LedgerUnavailableException();
            Assert.Equal(entry, Entries.GetOrAdd(entry.EventId, entry));
            if (entry.Stage == "delivery" && LoseReceipt) throw new LedgerUnavailableException();
            return Task.CompletedTask;
        }

        public Task<AuditPage> ReadAsync(AuditQuery query, CancellationToken ct)
            => throw new NotSupportedException();
    }

    [Fact]
    public async Task InvestigatorRequiresExactEvidenceAndNeverWrites()
    {
        Assert.Equal("合成乙", AccountInvestigator.Subject(" 合成乙怎么不见了？"));
        Assert.Equal("user2", AccountInvestigator.Subject("user2"));
        Assert.Null(AccountInvestigator.Subject("怎么不见了"));
        Assert.Null(AccountInvestigator.Subject("甲\n乙"));
        var request = Request(AccountChanges.Remove) with { Permission = AdminPermissionCatalog.AccountRemove };
        var scope = request.Child("scope", "confirmed") with { Targets = ["member"] };
        var intent = scope.Child("intent", "confirmed", "member");
        var work = intent.Child("work", "persisted");
        var removed = work.Child("completion", "removed");
        var receipt = removed.Child("delivery", "witnessed");
        var events = new[] { request.Child("response", "accepted"), receipt, removed, work, intent, scope, request };
        var read = new Mock<IAccountLedger>(MockBehavior.Strict);
        AuditPage page = new(events, 7, null, []);
        read.Setup(x => x.ReadAsync(It.IsAny<AuditQuery>(), It.IsAny<CancellationToken>()))
            .Returns(() => Task.FromResult(page));
        var agent = new AccountInvestigator(read.Object);
        Task<InvestigationReport?> Trace(string? anchor = null, bool pending = false) => agent.TraceAsync("member",
            anchor, request.OperationId, request.OperationId, "Disabled", pending, default);
        Assert.True((await Trace())!.CanReview);
        Assert.Null(await Trace(receipt.EventId));
        Assert.False((await Trace(pending: true))!.CanReview);
        page = page with { Gaps = ["partial"], Next = 2 };
        Assert.False((await Trace())!.CanReview);
        Assert.Null(await Trace(receipt.EventId));
        var unrelated = removed with { TargetId = "different-member" };
        page = new([unrelated], 7, 4, ["partial"]);
        Assert.Null(await Trace(unrelated.EventId));
        read.Verify(x => x.ReadAsync(It.Is<AuditQuery>(q => q.Field == "eventId" && q.Cursor != null),
            It.IsAny<CancellationToken>()), Times.Never);
        page = new(events.Where(e => e != receipt).ToArray(), 7, null, []);
        Assert.False((await Trace())!.CanReview);
        page = new(events.Select(e => e == work ? work with { Identity = Admin with { ActorId = "other" } } : e).ToArray(), 7, null, []);
        Assert.False((await Trace())!.CanReview);
        page = new([events[0], receipt], 7, 5, ["partial"]);
        read.Setup(x => x.ReadAsync(It.Is<AuditQuery>(q => q.Cursor == 5), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new AuditPage([removed, work, intent, scope, request], 7, null, ["partial"]));
        foreach (var report in new[] { await Trace(), await Trace(removed.EventId) })
        {
            Assert.NotNull(report);
            Assert.Contains(report.Findings, f => f.Evidence.EventId == removed.EventId);
            Assert.False(report.CanReview);
        }
        read.Verify(x => x.AppendAsync(It.IsAny<AccountAuditEvent>(), It.IsAny<CancellationToken>()), Times.Never);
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
        var receipt = Assert.Single(journal.Entries.Values, e => e.Result == "removed");
        Assert.Equal("actor-a", receipt.Identity.ActorId);
        var work = journal.Entries[receipt.ParentId!];
        Assert.Equal("work", work.Stage);
        var scope = journal.Entries[journal.Entries[work.ParentId!].ParentId!];
        Assert.Equal(req.EventId, scope.ParentId);
        Assert.Equal(plan.Snapshots.Keys.ToArray(), scope.Targets);
        Assert.DoesNotContain("never-record-this", JsonSerializer.Serialize(journal.Entries.Values));
        await db.Users.UpdateOneAsync(u => u.UserId == "observer-c", Builders<User>.Update.Set(u => u.DisplayName, "later"));
        // An incomplete restore can re-run one-time grants. Never approve the changed identity.
        await db.Users.UpdateOneAsync(u => u.UserId == "viewer-b",
            Builders<User>.Update.Set(u => u.PermAllow, new List<string> { "access", "emergence-agent.use" }));
        var drift = Request(AccountChanges.Restore);
        var blocked = await changes.PrepareAsync(drift, drift.Action, ["viewer-b"], default);
        Assert.Equal("changed", Assert.Single(blocked!.Items).Blocked);
        Assert.NotNull((await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync()).Removal);
        await db.Users.UpdateOneAsync(u => u.UserId == "viewer-b",
            Builders<User>.Update.Set(u => u.PermAllow, removed.PermAllow));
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
        journal.LoseReceipt = true;
        await Service().DrainAsync(default);
        Assert.Equal("restored", journal.Entries[after.PendingAccountAudit!.EventId].Result);
        var persisted = (await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync()).PendingAuditDispatch!;
        Assert.NotNull(persisted.Receipt);
        Assert.Equal(after.PendingAccountAudit.EventId, persisted.Receipt!.ParentId);
        Assert.Equal(persisted.Receipt, journal.Entries[persisted.Receipt.EventId]);
        Assert.Equal("redelivered", persisted.Receipt.Result);
        Assert.Equal(restore.Identity, persisted.Receipt.Identity);
        journal.LoseReceipt = false;
        await Task.WhenAll(Service().DrainAsync(default), Service().DrainAsync(default));
        Assert.Single(journal.Entries.Values, e => e.Stage == "delivery" && e.ParentId == after.PendingAccountAudit.EventId);
        Assert.Single(journal.Entries.Values, e => e.Stage == "retry" && e.ParentId == persisted.Work!.EventId);
        Assert.Null((await db.Users.Find(u => u.UserId == "viewer-b").SingleAsync()).PendingAccountAudit);
        Assert.Equal("changed", (await changes.ApplyAsync(plan, req, default)).Items[0].Result);
        var one = Request(AccountChanges.Remove);
        var two = Request(AccountChanges.Remove);
        var p1 = await Plan(changes, cache.Object, one, "viewer-b");
        var p2 = await Plan(changes, cache.Object, two, "viewer-b");
        var competing = await Task.WhenAll(changes.ApplyAsync(p1, one, default), changes.ApplyAsync(p2, two, default));
        Assert.Equal(1, competing.Sum(r => r.DeletedCount));
    }

    [Fact]
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    public async Task PendingWorkHonorsLeaseScopeAndIsolatesUnconfirmedTargets()
    {
        var registry = new BackgroundTaskAdmissionRegistry(new ConfigurationBuilder().Build());
        var admission = registry.Check(typeof(AccountAuditDelivery));
        Assert.Equal(BackgroundTaskKind.UserRunConsumer, admission.Kind);
        Assert.True(admission.Allowed);
        Assert.False(registry.Check(typeof(AccountAuditTests)).Allowed);
        Assert.False(string.IsNullOrEmpty(Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION")));
        await using var mongo = await RunMongoFixture.CreateAsync("account_dispatch");
        var db = mongo.Db;
        var journal = new Journal { FailStage = "completion" };
        var cache = Cache();
        AccountChanges Service() => new(db, journal, cache.Object, Mock.Of<ISystemRoleCacheService>(),
            NullLogger<AccountChanges>.Instance);
        var changes = Service();
        var users = new[] { "paused", "wrong-scope", "ready", "invalid", "legacy", "mismatched" };
        foreach (var id in users)
        {
            await db.Users.InsertOneAsync(new User { UserId = id, Username = id, Status = UserStatus.Active });
            var request = Request(AccountChanges.Remove);
            var review = await Plan(changes, cache.Object, request, id);
            Assert.Equal("pending", (await changes.ApplyAsync(review, request, default)).Items[0].Result);
        }
        var update = Builders<User>.Update;
        await db.Users.UpdateOneAsync(u => u.UserId == "paused",
            update.Set(u => u.PendingAuditDispatch!.LeaseUntil, DateTime.UtcNow.AddMinutes(2)));
        await db.Users.UpdateOneAsync(u => u.UserId == "wrong-scope",
            update.Set(u => u.PendingAuditScope, "another-deployment"));
        await db.Users.UpdateOneAsync(u => u.UserId == "invalid", update.Set(u => u.AccountRevision, "different"));
        var legacy = await db.Users.Find(u => u.UserId == "legacy").SingleAsync();
        var original = legacy.PendingAccountAudit! with { ParentId = legacy.PendingAuditDispatch!.Work!.ParentId };
        var unrelated = original.Child("delivery", "witnessed");
        await db.Users.UpdateOneAsync(u => u.UserId == "mismatched",
            update.Set(u => u.PendingAuditDispatch!.Receipt, unrelated));
        await db.Users.UpdateOneAsync(u => u.UserId == "legacy",
            update.Unset(u => u.PendingAuditDispatch).Set(u => u.PendingAccountAudit, original));
        journal.FailStage = null;
        await Task.WhenAll(Service().DrainAsync(default), Service().DrainAsync(default));
        var all = await db.Users.Find(_ => true).ToListAsync();
        Assert.All(all.Where(u => u.UserId is "paused" or "wrong-scope" or "invalid" or "mismatched"),
            u => Assert.NotNull(u.PendingAccountAudit));
        Assert.DoesNotContain(unrelated.EventId, journal.Entries.Keys);
        Assert.All(all.Where(u => u.UserId is "ready" or "legacy"), u => Assert.Null(u.PendingAccountAudit));
        Assert.Equal(original, journal.Entries[original.EventId]);
        Assert.Single(journal.Entries.Values, e => e.Stage == "delivery" && e.TargetId == "ready");
        Assert.All(all, u => Assert.Equal(UserStatus.Disabled, u.Status));

        var invalid = all.Single(u => u.UserId == "invalid");
        await db.Users.InsertManyAsync(Enumerable.Range(1, 50).Select(n => new User
        {
            UserId = $"bad{n:D2}", Username = $"bad{n:D2}", PendingAccountAudit = invalid.PendingAccountAudit,
            PendingAuditScope = invalid.PendingAuditScope, PendingAuditDispatch = invalid.PendingAuditDispatch
        }));
        await db.Users.InsertOneAsync(new User { UserId = "z-last", Username = "z-last", Status = UserStatus.Active });
        journal.FailStage = "completion";
        var last = Request(AccountChanges.Remove);
        var lastPlan = await Plan(changes, cache.Object, last, "z-last");
        Assert.Equal("pending", (await changes.ApplyAsync(lastPlan, last, default)).Items[0].Result);
        journal.FailStage = null;
        var cursor = await Service().DrainAsync(default);
        Assert.Equal("bad50", cursor);
        Assert.Null(await Service().DrainAsync(default, cursor));
        Assert.Single(journal.Entries.Values, e => e.Stage == "delivery" && e.TargetId == "z-last");
        Assert.Equal(50L, await db.Users.CountDocumentsAsync(u => u.UserId.StartsWith("bad") && u.PendingAccountAudit != null));
    }
}


// In-process ASP.NET routes, real signed synthetic credentials and CI-only Mongo.
// The receipt store and cache are test doubles. No preview or live accounts.
public sealed class AccountRouteTests
{
    private sealed class Controllers : IApplicationFeatureProvider<ControllerFeature>
    {
        public void PopulateFeature(IEnumerable<ApplicationPart> parts, ControllerFeature feature)
        {
            feature.Controllers.Clear();
            foreach (var type in new[] { typeof(UsersController), typeof(PrdAgent.Api.Controllers.Api.GroupsController),
                         typeof(AuthController), typeof(LabController),
                         typeof(AccountSafetyController), typeof(AuthzController) })
                feature.Controllers.Add(type.GetTypeInfo());
        }
    }

    private sealed class Receipts : IAccountLedger
    {
        public readonly List<AccountAuditEvent> Events = new();
        public string? OfflineAt { get; set; }
        public Action<AccountAuditEvent>? BeforeAppend { get; set; }

        public Task AppendAsync(AccountAuditEvent entry, CancellationToken ct)
        {
            BeforeAppend?.Invoke(entry);
            if (OfflineAt == entry.Stage) throw new LedgerUnavailableException();
            Events.Add(entry);
            return Task.CompletedTask;
        }

        public Task<AuditPage> ReadAsync(AuditQuery query, CancellationToken ct)
        {
            Assert.Equal("targetId", query.Field);
            return Task.FromResult(new AuditPage(Events.Where(e => e.TargetId == query.Value).ToArray(),
                Events.Count, null, []));
        }
    }

    private static async Task<T> Read<T>(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = await response.Content.ReadFromJsonAsync<ApiResponse<T>>();
        Assert.True(result?.Success == true);
        return Assert.IsType<T>(result!.Data);
    }

    [Fact]
    [Trait("Category", TestCategories.Integration), Trait("CIService", "MongoDB")]
    public async Task UsersRoutesPreserveVerifiedOriginAndRefuseUnconfirmedActions()
    {
        Assert.Equal("mongodb://127.0.0.1:27017", Environment.GetEnvironmentVariable("MONGODB_TEST_CONNECTION"));
        await using var mongo = await RunMongoFixture.CreateAsync("map_account_routes");
        var db = mongo.Db;
        var actor = new User { UserId = "actor-a", Username = "fixture_a", Role = UserRole.ADMIN,
            PermAllow = [AdminPermissionCatalog.Super] };
        var member = new User { UserId = "viewer-b", Username = "fixture_b", Role = UserRole.QA,
            PermAllow = [AdminPermissionCatalog.Access, AdminPermissionCatalog.GroupsRead] };
        await db.Users.InsertManyAsync([actor, member]);
        var cache = new Mock<ICacheManager>();
        var values = new ConcurrentDictionary<string, object>();
        void Register<T>() where T : class
        {
            cache.Setup(c => c.SetAsync(It.IsAny<string>(), It.IsAny<T>(), It.IsAny<TimeSpan?>()))
                .Callback<string, T, TimeSpan?>((key, value, _) => values[key] = value).Returns(Task.CompletedTask);
            cache.Setup(c => c.GetAsync<T>(It.IsAny<string>()))
                .Returns((string key) => Task.FromResult(values.GetValueOrDefault(key) as T));
        }
        Register<AuthRefreshSession>();
        Register<AccountPlan>();
        Register<ViewGrant>();
        cache.Setup(c => c.RemoveAsync(It.IsAny<string>())).Callback<string>(key => values.TryRemove(key, out _))
            .Returns(Task.CompletedTask);
        var receipts = new Receipts();
        var secret = Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));
        var signer = new JwtService(secret, "fixture", "account-routes");
        var auth = new AuthSessionService(cache.Object, secret);
        var (session, refresh) = await auth.CreateRefreshSessionAsync(actor.UserId, "admin");
        var users = new Mock<IUserService>();
        users.Setup(s => s.GetByIdAsync(It.IsAny<string>())).Returns(async (string id) =>
            await db.Users.Find(u => u.UserId == id).FirstOrDefaultAsync());

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        var services = builder.Services;
        services.AddSingleton(db);
        services.AddSingleton(cache.Object);
        services.AddSingleton<IAccountLedger>(receipts);
        services.AddSingleton<IJwtService>(signer);
        services.AddSingleton<IAuthSessionService>(auth);
        services.AddSingleton(users.Object);
        services.AddSingleton<IAdminControllerScanner>(new AdminControllerScanner(
            NullLogger<AdminControllerScanner>.Instance, typeof(UsersController).Assembly));
        services.AddSingleton(Mock.Of<ISystemRoleCacheService>());
        services.AddSingleton<IAdminPermissionService, AdminPermissionService>();
        services.AddSingleton(Mock.Of<ILoginAttemptService>());
        services.AddSingleton(Mock.Of<IIdGenerator>());
        services.AddSingleton(Mock.Of<IAssetStorage>());
        services.AddSingleton<ProfileAvatarGenerationCleanupService>();
        services.AddSingleton(Mock.Of<IChatService>());
        services.AddSingleton(Mock.Of<IMessageRepository>());
        services.AddSingleton(Mock.Of<IGroupMessageStreamHub>());
        services.AddSingleton(Mock.Of<ISessionService>());
        services.AddSingleton(Mock.Of<IGroupMessageSeqService>());
        services.AddScoped<AuditSessions>();
        services.AddScoped<AccountChanges>();
        services.AddScoped<IDeploymentLoginPolicies, DeploymentLoginPolicies>();
        services.AddScoped<LoginPolicyChanges>();
        services.AddControllers().AddApplicationPart(typeof(UsersController).Assembly)
            .ConfigureApplicationPartManager(m => m.FeatureProviders.Add(new Controllers()));
        services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(options =>
        {
            options.MapInboundClaims = false;
            options.TokenValidationParameters = new TokenValidationParameters
            {
                ValidIssuer = "fixture", ValidAudience = "account-routes",
                IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(secret)),
                ValidateIssuerSigningKey = true, ValidateIssuer = true, ValidateAudience = true, ValidateLifetime = true
            };
            options.Events = new JwtBearerEvents
            {
                OnTokenValidated = async context =>
                {
                    var principal = context.Principal!;
                    var binding = context.HttpContext.RequestServices.GetRequiredService<AuditSessions>();
                    if (!await binding.VerifyAsync(context.HttpContext, principal, principal.FindFirst("sub")!.Value,
                        principal.FindFirst("sessionKey")!.Value)) context.Fail("inactive");
                }
            };
        });
        services.AddAuthorization();
        await using var app = builder.Build();
        app.UseAuthentication();
        app.UseMiddleware<AccountPolicyDenialMiddleware>();
        app.UseAuthorization();
        app.UseMiddleware<AccountAuditMiddleware>();
        app.UseMiddleware<AdminPermissionMiddleware>();
        app.MapControllers();
        await app.StartAsync();
        using var client = app.GetTestClient();
        const string remove = "/api/users/bulk-delete";
        const string audit = "/api/users/safety/audit?field=targetId&value=viewer-b";
        var ids = new[] { member.UserId };
        Task<HttpResponseMessage> Prepare(string action) => client.PostAsJsonAsync("/api/users/safety/prepare", new { action, userIds = ids });
        Task<HttpResponseMessage> Confirm(string path, ReviewPlan plan)
        {
            var msg = new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = JsonContent.Create(new { userId = member.UserId, userIds = ids, plan.Confirmation })
            };
            msg.Headers.Add("X-Account-Operation", plan.OperationId);
            return client.SendAsync(msg);
        }
        void SignIn(string token) => client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(audit)).StatusCode);
        Assert.Contains(receipts.Events, e => e.Stage == "policy" && e.Identity.ActorId == "unknown");
        var renewed = await Read<LoginResponse>(await client.PostAsJsonAsync("/api/v1/auth/refresh",
            new { userId = actor.UserId, clientType = "admin", sessionKey = session, refreshToken = refresh }));
        SignIn(renewed.AccessToken);
        Assert.StartsWith(AuthRefreshSession.DirectAdminPrefix, session);
        const string loginPath = "/api/users/login-page";
        var settings = new { passwordLoginDisabled = false,
            page = new { title = "private-title", notice = "private-notice", methodOrder = new[] { "passkey", "google" } } };
        using var policyScope = app.Services.CreateScope();
        var policies = policyScope.ServiceProvider.GetRequiredService<IDeploymentLoginPolicies>();
        receipts.OfflineAt = "intent";
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PutAsJsonAsync(loginPath, settings)).StatusCode);
        Assert.Null((await policies.ReadAsync(default)).Page);
        receipts.OfflineAt = "completion";
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PutAsJsonAsync(loginPath, settings)).StatusCode);
        var changed = await policies.ReadAsync(default);
        var awaiting = Assert.IsType<AccountAuditEvent>(changed.PendingLoginAudit);
        Assert.Equal(actor.UserId, awaiting.Identity.ActorId);
        Assert.Equal("login-" + AuditSessions.Ref(policies.Deployment), awaiting.TargetId);
        Assert.Equal("password.inherit.methods.inherit", awaiting.Before);
        Assert.Equal("password.on.methods.passkey.google", awaiting.After);
        Assert.Equal(changed.AuditRevision, awaiting.OperationId);
        receipts.OfflineAt = null;
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.PutAsJsonAsync(loginPath, settings)).StatusCode);
        await policyScope.ServiceProvider.GetRequiredService<LoginPolicyChanges>().DrainAsync(default);
        Assert.Null((await policies.ReadAsync(default)).PendingLoginAudit);
        Assert.Single(receipts.Events, e => e.EventId == awaiting.EventId && e.ParentId == awaiting.ParentId);
        Assert.Equal(HttpStatusCode.OK, (await client.PutAsJsonAsync(loginPath, settings)).StatusCode);
        Assert.DoesNotContain("private-", JsonSerializer.Serialize(receipts.Events));
        var finalRevision = (await policies.ReadAsync(default)).AuditRevision;
        Assert.Equal(actor.UserId, (await cache.Object.GetAsync<AuthRefreshSession>(
            CacheKeys.ForAuthRefresh(actor.UserId, "admin", session)))!.OriginUserId);
        var legacy = await client.PostAsJsonAsync(remove, new { userIds = ids });
        Assert.Equal(HttpStatusCode.Conflict, legacy.StatusCode);
        Assert.Equal(HttpStatusCode.Gone, (await client.PostAsJsonAsync("/api/users/initialize", new { })).StatusCode);
        var plan = await Read<ReviewPlan>(await Prepare(AccountChanges.Switch));
        receipts.OfflineAt = "completion";
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await Confirm("/api/lab/impersonate", plan)).StatusCode);
        Assert.Empty(values.Values.OfType<ViewGrant>());
        receipts.OfflineAt = null;
        plan = await Read<ReviewPlan>(await Prepare(AccountChanges.Switch));
        var view = await Read<AdminImpersonateResponse>(await Confirm("/api/lab/impersonate", plan));
        Assert.Equal(actor.UserId, view.ActorId);
        SignIn(view.AccessToken);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PutAsJsonAsync(loginPath, settings)).StatusCode);
        Assert.Equal(finalRevision, (await policies.ReadAsync(default)).AuditRevision);
        Assert.Contains(receipts.Events, e => e.Action == LoginPolicyChanges.Action && e.Result == "denied"
            && e.Identity.ActorId == actor.UserId && e.Identity.EffectiveId == member.UserId);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/authz/me")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/groups")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/users")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(remove, new { userIds = ids })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(audit)).StatusCode);
        var denied = Assert.Single(receipts.Events, e => e.Identity.Source == AuditSessions.View &&
            e.Action == AccountChanges.Remove && e.Result == "denied");
        Assert.Equal(actor.UserId, denied.Identity.ActorId);
        Assert.Equal(member.UserId, denied.Identity.EffectiveId);
        Assert.Equal(plan.OperationId, denied.Identity.GrantOperationId);
        Assert.Equal(AuditSessions.Ref(session), denied.Identity.ParentSessionRef);
        var grant = Assert.Single(values.Values.OfType<ViewGrant>());
        Assert.Equal(grant.EventId, denied.Identity.GrantId);
        Assert.Contains(receipts.Events, e => e.Action == "view.Authz.Me" && e.Result == "accepted");
        var revokedBeforeAudit = false;
        receipts.BeforeAppend = e =>
        {
            if (e is { Action: "account.exit", Stage: "request" })
                revokedBeforeAudit = !values.Values.OfType<ViewGrant>().Any();
        };
        receipts.OfflineAt = "request";
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/v1/auth/end-view", null)).StatusCode);
        Assert.True(revokedBeforeAudit);
        receipts.BeforeAppend = null;
        receipts.OfflineAt = null;
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);
        SignIn(renewed.AccessToken);
        var another = await Read<ReviewPlan>(await Prepare(AccountChanges.Switch));
        var temporary = await Read<AdminImpersonateResponse>(await Confirm("/api/lab/impersonate", another));
        SignIn(temporary.AccessToken);
        var active = Assert.Single(values, pair => pair.Value is ViewGrant);
        values[active.Key] = ((ViewGrant)active.Value) with { ExpiresAt = DateTime.UtcNow.AddMinutes(-1) };
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);
        values[active.Key] = ((ViewGrant)active.Value) with { ParentRevision = "before-restore" };
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);
        values[active.Key] = active.Value;
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/authz/me")).StatusCode);
        SignIn(renewed.AccessToken);
        revokedBeforeAudit = false;
        receipts.BeforeAppend = e =>
        {
            if (e is { Action: "account.logout", Stage: "request" })
                revokedBeforeAudit = !values.ContainsKey(CacheKeys.ForAuthRefresh(actor.UserId, "admin", session));
        };
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/v1/auth/end-session", null)).StatusCode);
        Assert.True(revokedBeforeAudit);
        receipts.BeforeAppend = null;
        SignIn(temporary.AccessToken);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);

        // Fresh independent login. No mechanism converts B's view credential back to A.
        var (fresh, _) = await auth.CreateRefreshSessionAsync(actor.UserId, "admin");
        SignIn(signer.GenerateAccessToken(actor, "admin", fresh, 1));
        var (oldSession, _) = await auth.CreateRefreshSessionAsync(member.UserId, "admin");
        var oldMember = signer.GenerateAccessToken(member, "admin", oldSession, 1);
        var removePlan = await Read<ReviewPlan>(await Prepare(AccountChanges.Remove));
        receipts.OfflineAt = "scope";
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await Confirm(remove, removePlan)).StatusCode);
        Assert.Null((await db.Users.Find(u => u.UserId == member.UserId).SingleAsync()).Removal);
        receipts.OfflineAt = null;
        var result = await Read<ChangeReceipt>(await Confirm(remove, removePlan));
        Assert.Equal("removed", Assert.Single(result.Items).Result);
        Assert.Equal("replayed", Assert.Single((await Read<ChangeReceipt>(await Confirm(remove, removePlan))).Items).Result);
        var page = await Read<AuditPage>(await client.GetAsync(audit));
        var removed = Assert.Single(page.Events, e => e.Result == "removed");
        Assert.Equal(actor.UserId, removed.Identity.ActorId);
        Assert.Equal(removePlan.OperationId, removed.OperationId);
        Assert.Equal(AuditSessions.Ref(fresh), removed.Identity.SessionRef);
        SignIn(oldMember);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);
        SignIn(signer.GenerateAccessToken(actor, "admin", fresh, 1));
        var restore = await Read<ReviewPlan>(await Prepare(AccountChanges.Restore));
        var restored = await Read<ChangeReceipt>(await Confirm("/api/users/safety/restore", restore));
        Assert.Equal("restored", Assert.Single(restored.Items).Result);
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsync("/api/v1/auth/end-session", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(audit)).StatusCode);
        SignIn(oldMember);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/authz/me")).StatusCode);
        var recovered = await db.Users.Find(u => u.UserId == member.UserId).SingleAsync();
        var (newSession, _) = await auth.CreateRefreshSessionAsync(member.UserId, "admin");
        SignIn(signer.GenerateAccessToken(recovered, "admin", newSession, 1));
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/authz/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync(audit)).StatusCode);
    }
}
